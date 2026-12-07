"use server";

import { prisma } from "@/lib/db";
import type { MainSectionContent } from "@/types";
import { revalidatePath } from "next/cache";
import { applyTextOverlay } from "@/lib/text-overlay";

const CONCEPT_PROMPT_TEMPLATE = `You are an editorial visual concept designer for a high-end magazine (like The Economist or Bloomberg Businessweek).

Read the following newsletter section carefully. Extract:
1. The central theme or subject (e.g. AI regulation, market concentration, climate tech, geopolitics)
2. The emotional tone (e.g. tension, optimism, disruption, fragility, power shift)
3. Key players or forces involved (e.g. governments, corporations, technologies, markets)

Then write a single DALL-E image prompt (max 800 characters) that:
- Uses a concrete visual metaphor directly tied to the theme you extracted — do NOT use generic concepts
- Looks like a real photograph — shot on a professional camera, natural lighting, documentary or editorial photography style
- Feels grounded and real, NOT futuristic, digital, or illustrated — no glowing effects, no sci-fi aesthetics, no CGI look
- Specifies lighting (e.g. golden hour, overcast, studio), color palette, and mood aligned with the emotional tone
- Has NO text, logos, flags, faces, or brand names
- Assumes a wide 16:9 frame, as if shot by a photojournalist for a magazine cover

Examples of theme-to-metaphor mapping (for reference only — create your own based on the actual text):
- AI regulation → a lone chess board on a government office desk, natural window light, documentary photography
- Market crash → an empty trading floor at dusk, chairs overturned, warm late light casting long shadows
- Climate finance → a dried riverbed with cracked earth beside a lush green field, shot on a 35mm lens

Reply with ONLY the image prompt. No explanation, no preamble.

SECTION:
{SECTION_TEXT}`;

/**
 * Build the full section text from a GeneratedSection's content
 */
function buildSectionText(content: MainSectionContent): string {
  const title =
    content.selectedTitle === "__custom__"
      ? content.customTitle || content.titleOptions[0]
      : content.selectedTitle || content.titleOptions[0];

  return `${title}\n\nWhy it matters:\n${content.whyItMatters}\n\nMy thoughts on it:\n${content.myThoughts}`;
}

export type GenerateImageResult =
  | { ok: true; imageData: string; mimeType: string }
  | { ok: false; error: string };

/**
 * Generate an editorial cover image for a newsletter section.
 *
 * Returns a result object instead of throwing: Next.js strips thrown error
 * messages from server actions in production, which left the UI showing a
 * generic error and hid the real cause (e.g. a retired OpenAI model).
 */
export async function generateImage(
  issueId: string,
  sectionId: string,
  imageDateRaw?: string
): Promise<GenerateImageResult> {
  try {
    const result = await generateImageOrThrow(issueId, sectionId, imageDateRaw);
    return { ok: true, ...result };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[generateImage] failed:", message);
    return { ok: false, error: message };
  }
}

async function generateImageOrThrow(
  issueId: string,
  sectionId: string,
  /** Optional override (YYYY-MM-DD) for the date rendered into the overlay. Persisted if given. */
  imageDateRaw?: string
): Promise<{ imageData: string; mimeType: string }> {
  console.log("[generateImage] issueId=%s sectionId=%s imageDateRaw=%s", issueId, sectionId, imageDateRaw);

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not set. Add it to your .env file.");
  }

  // Persist the chosen date first (if any). One action, one source of truth.
  if (imageDateRaw && /^\d{4}-\d{2}-\d{2}$/.test(imageDateRaw)) {
    const [y, m, d] = imageDateRaw.split("-").map(Number);
    const imageDate = new Date(y, m - 1, d, 9, 0, 0, 0);
    await prisma.issue.update({
      where: { id: issueId },
      data: { imageDate },
    });
  }

  // Fetch the section + issue dates in parallel
  const [section, issue] = await Promise.all([
    prisma.generatedSection.findUnique({
      where: { id: sectionId },
      include: { linkItem: true },
    }),
    prisma.issue.findUnique({
      where: { id: issueId },
      select: { publishDate: true, imageDate: true },
    }),
  ]);

  if (!section) throw new Error("Section not found");

  // Parse the section content
  const content: MainSectionContent = JSON.parse(
    section.editedContent || section.content
  );

  // Build the full text for the prompt
  const sectionText = buildSectionText(content);

  // Step 1: Use Claude to generate a concise DALL-E prompt from the section text
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (!anthropicKey) throw new Error("ANTHROPIC_API_KEY is not set.");

  const conceptResponse = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": anthropicKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 300,
      // Off: with thinking on, a small budget can be spent entirely on thinking (empty reply).
      thinking: { type: "disabled" },
      messages: [
        {
          role: "user",
          content: CONCEPT_PROMPT_TEMPLATE.replace("{SECTION_TEXT}", sectionText),
        },
      ],
    }),
  });

  if (!conceptResponse.ok) {
    const err = await conceptResponse.text();
    console.error("Claude API error:", conceptResponse.status, err);
    throw new Error(`Claude API error ${conceptResponse.status}: ${err.slice(0, 300)}`);
  }

  const conceptData = await conceptResponse.json();
  const prompt = conceptData.content?.find((b: { type: string }) => b.type === "text")?.text?.trim();
  if (!prompt) throw new Error("Claude did not return a prompt.");

  console.log("Generated DALL-E prompt:", prompt);

  // Step 2: Call OpenAI DALL-E 3 API with the concise prompt
  const response = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      // gpt-image-1 was retired by OpenAI (Nov 2026: "model does not exist").
      // Overridable via env so the next retirement is a config change, not a deploy.
      // Returns base64 directly (no response_format flag).
      model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2",
      prompt,
      n: 1,
      size: "1536x1024",
    }),
    signal: AbortSignal.timeout(120000),
  });

  if (!response.ok) {
    const error = await response.text();
    console.error("OpenAI API error:", response.status, error);
    let detail = "";
    try {
      detail = JSON.parse(error)?.error?.message ?? "";
    } catch {
      detail = error.slice(0, 300);
    }
    throw new Error(`OpenAI API error ${response.status}${detail ? `: ${detail}` : ""}`);
  }

  const data = await response.json();
  const imageData: string | null = data.data?.[0]?.b64_json ?? null;
  const mimeType = "image/png";

  if (!imageData) {
    throw new Error("OpenAI did not return an image. Try again.");
  }

  // Apply text overlay: "[ WEEKLY SNAPSHOT ]" + date.
  // Prefer imageDate (user-overridable) and fall back to publishDate.
  const overlayDate = issue?.imageDate ?? issue?.publishDate ?? null;
  const finalImageData = await applyTextOverlay(imageData, overlayDate);

  // Save to database
  await prisma.generatedImage.create({
    data: {
      issueId,
      sectionId,
      prompt,
      imageData: finalImageData,
      mimeType,
    },
  });

  revalidatePath(`/issues/${issueId}`);

  return { imageData: finalImageData, mimeType };
}
