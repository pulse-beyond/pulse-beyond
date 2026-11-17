"use server";

import { prisma } from "@/lib/db";
import type { MainSectionContent } from "@/types";
import { usableTitle } from "@/lib/link-utils";
import { revalidatePath } from "next/cache";

/**
 * Format a date as "Mon DD, YYYY" (e.g. "Feb 08, 2026").
 * Falls back to the raw title if no publishDate is set.
 */
function formatHeaderDate(date: Date | null): string | null {
  if (!date) return null;
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
  });
}

/** Build the final newsletter text for export */
export async function buildExport(
  issueId: string,
  format: "txt" | "md" = "txt"
) {
  const issue = await prisma.issue.findUnique({
    where: { id: issueId },
    include: {
      links: { orderBy: { order: "asc" } },
      events: { where: { included: true }, orderBy: { order: "asc" } },
      sections: {
        where: { sectionType: "main" },
        orderBy: { order: "asc" },
        include: { linkItem: true },
      },
    },
  });

  if (!issue) throw new Error("Issue not found");

  const lines: string[] = [];

  // ── Header ──
  const dateStr = formatHeaderDate(issue.publishDate);
  const header = dateStr ? `Weekly Snapshot - ${dateStr}` : issue.title;
  lines.push(header);
  lines.push("");

  // ── Main sections ──
  // Build a map of linkItemId → list of URLs for the "Read more" section
  const sectionLinks: { title: string; urls: string[] }[] = [];

  for (let i = 0; i < issue.sections.length; i++) {
    const section = issue.sections[i];
    const content: MainSectionContent = JSON.parse(
      section.editedContent || section.content
    );
    const fallbackTitle =
      content.titleOptions?.[0] ||
      usableTitle(section.linkItem?.metaTitle) ||
      `Topic ${i + 1}`;
    const title =
      (content.selectedTitle === "__custom__"
        ? content.customTitle
        : content.selectedTitle) || fallbackTitle;

    // Spacing mirrors what Roberto publishes: a blank line between every block.
    // 👉 Section title
    lines.push(`👉 ${title}`);
    lines.push("");

    // ↳ Why it matters
    lines.push(`↳ Why it matters`);
    lines.push("");
    lines.push(content.whyItMatters);
    lines.push("");

    // ↳ My thoughts on it
    lines.push(`↳ My thoughts on it`);
    lines.push("");
    lines.push(content.myThoughts);
    lines.push("");

    // Collect links for this section — include ALL links from the same subjectGroup
    const linkedItem = section.linkItem;
    if (linkedItem) {
      const urls: string[] = [];

      // A subject's key is its subjectGroup, or the primary link's own id when that
      // is null: links added later via "Add another URL to this subject" point at the
      // primary's id while the primary itself keeps subjectGroup = null. Comparing
      // subjectGroup alone dropped those extra links (Roberto: 3 links, 1 exported).
      const key = linkedItem.subjectGroup ?? linkedItem.id;
      const groupLinks = issue.links.filter((l) => (l.subjectGroup ?? l.id) === key);
      for (const l of groupLinks.length ? groupLinks : [linkedItem]) {
        urls.push(l.shortUrl || l.url);
      }

      sectionLinks.push({ title, urls });
    }
  }

  // ── Events section ──
  if (issue.events.length > 0) {
    lines.push(`👉 To Keep an Eye On`);
    lines.push("");

    for (const event of issue.events) {
      // Format: * Event title (Date, Location) – Description
      const locationPart = event.location ? `, ${event.location}` : "";
      lines.push(
        `* ${event.title} (${event.date}${locationPart}) – ${event.description}`
      );
    }
    lines.push("");
  }

  // ── Read more section ──
  // Group links by section title, then append any event source URLs
  const eventLinks = issue.events
    .map((e) => ({ title: e.title, url: e.shortUrl || e.sourceUrl }))
    .filter((e): e is { title: string; url: string } => !!e.url);

  if (sectionLinks.length > 0 || eventLinks.length > 0) {
    // Same heading style as every other section (👉 → bold heading when copied).
    lines.push(`👉 Read more about each topic`);
    lines.push("");

    // Links grouped by section
    for (const group of sectionLinks) {
      lines.push(group.title);
      lines.push("");
      for (const url of group.urls) {
        lines.push(`* ${url}`);
      }
      lines.push("");
    }

    // Event links, each labelled with the event name
    for (const ev of eventLinks) {
      lines.push(ev.title);
      lines.push("");
      lines.push(`* ${ev.url}`);
      lines.push("");
    }
  }

  const exportContent = lines.join("\n");

  // Save to database
  await prisma.export.create({
    data: {
      issueId,
      format,
      content: exportContent,
    },
  });

  revalidatePath(`/issues/${issueId}`);

  return exportContent;
}
