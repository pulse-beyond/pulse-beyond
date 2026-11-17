"use server";

import { prisma } from "@/lib/db";
import { shortenUrl } from "@/lib/tinyurl";
import { revalidatePath } from "next/cache";

/** Shorten all URLs for selected links and events in an issue */
export async function shortenAllLinks(issueId: string) {
  // Shorten selected links + secondary links from the same subject groups
  const allLinks = await prisma.linkItem.findMany({ where: { issueId } });
  // Group key = subjectGroup, or the link's own id for a primary with no group
  // (extra URLs added later point at that id). Same rule as export/generate.
  const keyOf = (l: { id: string; subjectGroup: string | null }) => l.subjectGroup ?? l.id;
  const selectedGroupIds = new Set(allLinks.filter((l) => l.selected).map(keyOf));
  const links = allLinks.filter((l) => l.selected || selectedGroupIds.has(keyOf(l)));

  for (const link of links) {
    const shortUrl = await shortenUrl(link.url);
    await prisma.linkItem.update({
      where: { id: link.id },
      data: { shortUrl },
    });
  }

  // Shorten event source URLs
  const events = await prisma.eventItem.findMany({
    where: { issueId },
  });

  for (const event of events) {
    if (event.sourceUrl) {
      const shortUrl = await shortenUrl(event.sourceUrl);
      await prisma.eventItem.update({
        where: { id: event.id },
        data: { shortUrl },
      });
    }
  }

  revalidatePath(`/issues/${issueId}`);
}
