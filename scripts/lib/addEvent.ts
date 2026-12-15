import fs from "fs/promises";
import { Page } from "playwright";

import { slotLabel } from "./clashes";
import {
  ALLOWED_EVENTS,
  VENUE,
  fetchEventDetails,
  sessionRecords,
} from "./scrapeCore";
import { isAtVenue } from "./venueFilter";

/**
 * Add ONE event, from its link, without scraping the whole venue page.
 * (CLI wrapper: scripts/add.ts.)  Kept free of file/process handling so it
 * can be tested with a fake browser page.
 */

/** What the card chip says when we can't learn it from the event page. */
export const DEFAULT_CATEGORY = "Stand up Comedy";

export interface EventLink {
  eventId: string; // upper-cased: "ET00312493" or "ET2MZYB7ED"
  url: string; // clean link, no query string
}

const EVENT_PATH = /^\/(events|plays|sports|activities)\/([^/]+)\/(ET[A-Z0-9]{8})(?:\/|$)/i;

/**
 * Accepts the link as copied from the browser: query strings, a trailing
 * "/date-time/MCBK", capitals and so on are all fine.
 */
export function parseEventLink(input: string): EventLink | { error: string } {
  let url: URL;

  try {
    url = new URL(input.trim());
  } catch {
    return { error: `"${input}" doesn't look like a link.` };
  }

  if (url.host !== VENUE.host) {
    return { error: `Expected a ${VENUE.host} link, but this one is for ${url.host}.` };
  }

  const match = url.pathname.match(EVENT_PATH);

  if (!match) {
    return {
      error:
        "Couldn't find an event id (ET…) in that link. It should look like " +
        `https://${VENUE.host}/events/<show-name>/ET00312493` +
        " (or an id like et2mzyb7ed)",
    };
  }

  // BookMyShow ids are "ET" + 8 digits (older) or 8 letters/digits (newer, and
  // lowercase in the address bar). The id is upper-cased for our records but
  // kept exactly as typed in the link we open.
  const eventId = match[3].toUpperCase();

  return { eventId, url: `${url.origin}/${match[1].toLowerCase()}/${match[2]}/${match[3]}` };
}

/** Replace every record of `eventId` with `records`; everything else untouched. */
export function replaceEventRecords<T extends { eventId: string; startDate: string }>(
  existing: T[],
  eventId: string,
  records: T[]
): T[] {
  return [...existing.filter((r) => r.eventId.toUpperCase() !== eventId.toUpperCase()), ...records].sort(
    (a, b) => Date.parse(a.startDate) - Date.parse(b.startDate)
  );
}

export type AddOutcome =
  | {
      kind: "added";
      title: string;
      records: any[];
      /** "Fri 9 Oct 8:00 PM" for each session */
      sessions: string[];
      category: string;
      categorySource: "flag" | "existing" | "default";
      /** the event isn't recognised as ours: the id must go into allowedEvents */
      needsAllowList: boolean;
      note?: string;
    }
  | { kind: "refused"; title: string; reason: string }
  | { kind: "nothing"; title: string; reason: string }
  | { kind: "failed"; reason: string };

export async function addEvent(
  page: Page,
  link: EventLink,
  previous: { eventId: string; category?: string; language?: string[] }[],
  opts: { category?: string; force?: boolean; now?: Date } = {}
): Promise<AddOutcome> {
  let scraped;

  try {
    scraped = await fetchEventDetails(page, link.url);
  } catch (error) {
    return { kind: "failed", reason: `Couldn't read the event page: ${(error as Error).message}` };
  }

  const { details, sessions } = scraped;

  // The parser hands back an empty "partial" event (instead of throwing) when
  // a page has no event data at all, e.g. a captcha or block page.
  if (!details.title && !details.venue && !details.startDate) {
    return {
      kind: "failed",
      reason:
        "The page had no event data. BookMyShow may have shown a captcha or block page; " +
        "check the browser window, then try again.",
    };
  }

  const title = details.title || link.eventId;
  const now = opts.now ?? new Date();

  // Is this a Ministry of Comedy show? Adding by hand is allowed to override
  // that, but only on purpose (--force).
  const normalCheck = isAtVenue({ ...details, eventId: link.eventId }, VENUE, ALLOWED_EVENTS);

  // BookMyShow's newer event pages often don't name a venue at all. We open
  // the date list for OUR venue code (…/date-time/MCBK), so if that list has
  // dates the show is ours. Only a venue that is named AND different is refused.
  const venueUnnamed = !normalCheck.ok && !(details.venue ?? "").trim() && sessions.length > 0;

  if (!normalCheck.ok && !venueUnnamed && !opts.force) {
    return { kind: "refused", title, reason: normalCheck.reason };
  }

  const existing = previous.find((r) => r.eventId.toUpperCase() === link.eventId);

  const [category, categorySource] = opts.category
    ? ([opts.category, "flag"] as const)
    : existing?.category
      ? ([existing.category, "existing"] as const)
      : ([DEFAULT_CATEGORY, "default"] as const);

  const base = {
    category,
    language: existing?.language ?? [],
    regionCode: VENUE.region.regionCode,
    ...details,
    eventId: link.eventId,
    bookingUrl: link.url,
  };

  const scrapedAt = now.toISOString();

  let records: any[];
  let note: string | undefined = venueUnnamed
    ? `The event page doesn't name a venue; added because ${VENUE.code} has dates for it.`
    : undefined;

  if (sessions.length) {
    records = sessionRecords(base, details, sessions, scrapedAt);
  } else {
    // Couldn't read the date list. Fall back to the one date in the page data
    // (what `npm run sync` does), but only if it hasn't already happened.
    if (!(Date.parse(details.startDate) > now.getTime())) {
      return { kind: "nothing", title, reason: "no upcoming dates found for this event" };
    }

    records = [{ ...base, venue: details.venue || VENUE.name, scrapedAt }];
    note = (note ? note + " " : "") + "Couldn't read the full list of dates, so only the date in the event data was added.";
  }

  return {
    kind: "added",
    title,
    records,
    sessions: records.map((r) => slotLabel(r.startDate)),
    category,
    categorySource,
    needsAllowList: !normalCheck.ok,
    note,
  };
}

/**
 * Remember an event id in "allowedEvents", so `sync` and `merge` keep a show
 * that was added by hand with --force. Everything else in the file is kept.
 */
export async function addToAllowList(configPath: string, eventId: string): Promise<void> {
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));

  config.allowedEvents = [...new Set([...(config.allowedEvents ?? []), eventId])];

  await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n");
}
