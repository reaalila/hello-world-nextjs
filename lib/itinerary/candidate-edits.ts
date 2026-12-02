import { formatItinerary, itineraryConstraints, validateGeneratedItinerary } from "./itinerary";

export function validateCandidateEdits(
  snapshot: unknown,
  request: string,
  title: string,
  guide: string,
) {
  const { maxMinutes, budgetLimit, strictBudget } = itineraryConstraints(request);
  const original = validateGeneratedItinerary(snapshot, maxMinutes, budgetLimit, strictBudget);
  if (!original.valid) return null;

  const sections = (text: string) => text.trim().replace(/\r\n/g, "\n").split(/\n[ \t]*\n/);
  const canonical = sections(formatItinerary(original.result).guide);
  const edited = sections(guide);

  if (edited.length !== canonical.length || edited[1] !== canonical[1]) return null;

  const stops = original.result.stops.map((stop, index) => {
    const [place, details, activity, ...extra] = edited[index + 2].split("\n");
    const [expectedPlace, expectedDetails] = canonical[index + 2].split("\n");
    if (place !== expectedPlace || details !== expectedDetails || !activity?.trim() || extra.length) return null;
    return { ...stop, activity: activity.trim() };
  });
  if (stops.some((stop) => stop === null)) return null;
  const tagline = edited[0].trim();

  if (!title.trim() || title.trim().length > 200 ||
      [title, tagline, ...stops.map((stop) => stop?.activity ?? "")].some((line) => /[\r\n\u2028\u2029]/.test(line))) {
    return null;
  }

  const checked = validateGeneratedItinerary({ title: title.trim(), tagline, stops }, maxMinutes, budgetLimit, strictBudget);
  return checked.valid ? formatItinerary(checked.result) : null;
}
