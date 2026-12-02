type ItineraryStop = {
  place: string;
  neighborhood: string;
  activity: string;
  durationMinutes: number;
  estimatedCostUsd: number;
  walkMinutesToNext: number;
};

type GeneratedItinerary = {
  title: string;
  tagline: string;
  stops: ItineraryStop[];
};

export type ValidatedItinerary = {
  generated: GeneratedItinerary;
  stops: ItineraryStop[];
  totalMinutes: number;
  totalCost: number;
};

type ValidationResult =
  | {
      valid: true;
      result: ValidatedItinerary;
    }
  | {
      valid: false;
      reason: string;
    };

// =========================================
// HELPER FUNCTIONS
// =========================================

// Format durations.
function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const remaining = minutes % 60;

  if (hours === 0) return `${minutes} min`;
  if (remaining === 0) return `${hours} hr`;

  return `${hours} hr ${remaining} min`;
}

// Count words.
function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

// Extract the requested time limit.
export function getTimeLimit(text: string): number | null {
  const words: Record<string, number> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
  };

  const hoursMatch = text.match(
    /\b(\d+(?:\.\d+)?|one|two|three|four|five|six)[\s-]*(?:hours?|hrs?|hr)\b/i
  );

  if (hoursMatch) {
    const value = hoursMatch[1].toLowerCase();
    const hours = words[value] ?? Number(value);

    return Math.round(hours * 60);
  }

  const minutesMatch = text.match(
    /\b(\d+)[\s-]*(?:minutes?|mins?)\b/i
  );

  return minutesMatch
    ? Number(minutesMatch[1])
    : null;
}

// Extract the requested budget.
export function getBudget(text: string): number | null {
  const match = text.match(
    /\$\s*(\d+(?:\.\d{1,2})?)/
  );

  return match ? Number(match[1]) : null;
}

// Identify budgets with an exclusive upper limit.
//
// Examples:
// "under $20" -> true
// "below $15" -> true
// "less than $10" -> true
// "up to $20" -> false
// "budget $0" -> false
//
// A $0 budget remains inclusive because
// spending cannot be less than $0.
export function isStrictBudget(text: string): boolean {
  return /\b(?:under|below|less than)\s*\$?\s*(\d+(?:\.\d+)?)/i.test(
    text
  );
}

// Normalize destination names.
export function normalizePlaceName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, "and")
    .replace(/[^a-zA-Z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .trim();
}

// =========================================
// DESTINATION VALIDATION
// =========================================

// Reject vague destination names.
const GENERIC_NAMES = new Set([
  "columbia university campus",
  "university campus",
  "manhattan",
  "new york city",
  "morningside heights",
  "upper west side",
  "neighborhood cafe",
  "local cafe",
  "nearby coffee shop",
]);

// Known permanently closed destinations.
//
// This is a limited safeguard, not a live
// database of operating businesses.
//
// Add entries only when their closure has
// been independently confirmed.
const CLOSED_VENUES = new Set([
  "printed matter st marks",
  "printed matter st marks place",
  "printed matter st marks bookstore",
  "printed matter st marks shop",
  "printed matter st marks location",
  "printed matter 38 st marks place",
  "printed matter at st marks",
]);

function isKnownClosedVenue(place: string): boolean {
  const normalized = normalizePlaceName(place);

  if (CLOSED_VENUES.has(normalized)) {
    return true;
  }

  // Catch variations such as
  // "Printed Matter / St. Marks".
  return (
    normalized.includes("printed matter") &&
    (
      normalized.includes("st marks") ||
      normalized.includes("saint marks") ||
      normalized.includes("38 st marks")
    )
  );
}

// =========================================
// OPTIONAL SPENDING VALIDATION
// =========================================

// Identify an activity that clearly describes
// browsing without requiring a purchase.
//
// This is intentionally conservative:
// it should not reject actual food purchases,
// admission fees, or paid experiences.
function isFreeBrowsingActivity(
  activity: string
): boolean {
  const text = activity.toLowerCase();

  const browsingLanguage =
    /\b(browse|browsing|window[\s-]?shop|window[\s-]?shopping|look through|leaf through|peruse|flip through)\b/i.test(
      text
    );

  if (!browsingLanguage) {
    return false;
  }

  // If the activity explicitly includes
  // purchasing or consuming something,
  // do not treat it as free browsing.
  const requiredPurchaseLanguage =
    /\b(buy|purchase|pay for|order|eat|taste|sample|savor|enjoy a meal|grab a bite|pick up a snack|ticket|admission|entry fee)\b/i.test(
      text
    );

  return !requiredPurchaseLanguage;
}

// =========================================
// STRUCTURAL VALIDATION
// =========================================

// Validate Gemini's structured response.
//
// Short itineraries need shorter activities
// so that walking fits within the time limit.
export function isValidItinerary(
  value: Partial<GeneratedItinerary>,
  minActivityMinutes: number
): value is GeneratedItinerary {
  if (
    typeof value.title !== "string" ||
    !value.title.trim() ||
    typeof value.tagline !== "string" ||
    !value.tagline.trim() ||
    wordCount(value.tagline) > 6 ||
    !Array.isArray(value.stops) ||
    value.stops.length < 2 ||
    value.stops.length > 3
  ) {
    return false;
  }

  return value.stops.every(
    (stop) =>
      stop &&
      typeof stop.place === "string" &&
      stop.place.trim().length > 0 &&
      typeof stop.neighborhood === "string" &&
      stop.neighborhood.trim().length > 0 &&
      typeof stop.activity === "string" &&
      wordCount(stop.activity) >= 12 &&
      wordCount(stop.activity) <= 25 &&
      Number.isInteger(stop.durationMinutes) &&
      stop.durationMinutes >= minActivityMinutes &&
      stop.durationMinutes <= 120 &&
      Number.isFinite(stop.estimatedCostUsd) &&
      stop.estimatedCostUsd >= 0 &&
      Number.isInteger(stop.walkMinutesToNext) &&
      stop.walkMinutesToNext >= 0 &&
      stop.walkMinutesToNext <= 30
  );
}

// =========================================
// ITINERARY VALIDATION
// =========================================

// Validate generated results and return
// specific feedback for Gemini retries.
export function validateGeneratedItinerary(
  value: unknown,
  maxMinutes: number,
  budgetLimit: number | null,
  strictBudget: boolean
): ValidationResult {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return {
      valid: false,
      reason: "The response was not a JSON object.",
    };
  }

  const candidate = value as Partial<GeneratedItinerary>;

  // Allow 10-minute activities for outings
  // lasting 45 minutes or less.
  const minActivityMinutes =
    maxMinutes <= 45 ? 10 : 15;

  // STEP A: Validate structure.
  if (
    !isValidItinerary(
      candidate,
      minActivityMinutes
    )
  ) {
    return {
      valid: false,
      reason:
        "The itinerary does not match the required structure. " +
        "Include exactly 2 or 3 stops, specific place names, " +
        `activity durations between ${minActivityMinutes} and 120 minutes, ` +
        "nonnegative costs, walking estimates between 0 and 30 minutes, " +
        "and 12–25 words per activity description.",
    };
  }

  // STEP B: Normalize the final walking segment.
  const stops = candidate.stops.map(
    (stop, index) => ({
      ...stop,
      walkMinutesToNext:
        index === candidate.stops.length - 1
          ? 0
          : stop.walkMinutesToNext,
    })
  );

  // STEP C: Check duplicate destinations.
  const placeNames = stops.map((stop) =>
    normalizePlaceName(stop.place)
  );

  if (
    new Set(placeNames).size !==
    placeNames.length
  ) {
    return {
      valid: false,
      reason:
        "The itinerary repeats a destination. " +
        "Choose distinct locations.",
    };
  }

  // STEP D: Reject generic destinations.
  if (
    placeNames.some((name) =>
      GENERIC_NAMES.has(name)
    )
  ) {
    return {
      valid: false,
      reason:
        "The itinerary includes a generic destination. " +
        "Use specific, recognizable places.",
    };
  }

  // STEP E: Reject known closed venues.
  const closedStop = stops.find((stop) =>
    isKnownClosedVenue(stop.place)
  );

  if (closedStop) {
    return {
      valid: false,
      reason:
        `"${closedStop.place}" is a known permanently closed venue. ` +
        "Replace it with an established destination " +
        "that is still operating. Do not recommend " +
        "the closed St. Marks location.",
    };
  }

  // STEP F: Reject unnecessary browsing costs.
  const paidBrowsingStop = stops.find(
    (stop) =>
      stop.estimatedCostUsd > 0 &&
      isFreeBrowsingActivity(stop.activity)
  );

  if (paidBrowsingStop) {
    return {
      valid: false,
      reason:
        `"${paidBrowsingStop.place}" has an estimated cost ` +
        `of $${paidBrowsingStop.estimatedCostUsd}, ` +
        "but the described activity only involves browsing. " +
        "Set estimatedCostUsd to 0 unless a purchase " +
        "is actually required for the activity.",
    };
  }

  // STEP G: Calculate total duration.
  const totalMinutes = stops.reduce(
    (sum, stop) =>
      sum +
      stop.durationMinutes +
      stop.walkMinutesToNext,
    0
  );

  // STEP H: Calculate estimated spending.
  const totalCost = stops.reduce(
    (sum, stop) =>
      sum + stop.estimatedCostUsd,
    0
  );

  // STEP I: Enforce the time limit.
  if (totalMinutes > maxMinutes) {
    return {
      valid: false,
      reason:
        `The itinerary takes ${totalMinutes} minutes, ` +
        `but the maximum is ${maxMinutes} minutes. ` +
        "Choose shorter activities or a more compact route. " +
        "Do not artificially shorten walking times.",
    };
  }

  // STEP J: Enforce the budget.
  //
  // Strict:
  // "under $20" rejects $20 or higher.
  //
  // Inclusive:
  // "up to $20" allows exactly $20.
  //
  // A $0 budget is treated as inclusive.
  const exceedsBudget =
    budgetLimit !== null &&
    (
      strictBudget && budgetLimit > 0
        ? totalCost >= budgetLimit
        : totalCost > budgetLimit
    );

  if (exceedsBudget) {
    const comparison =
      strictBudget && budgetLimit !== null && budgetLimit > 0
        ? "strictly less than"
        : "at most";

    return {
      valid: false,
      reason:
        `The estimated cost is $${totalCost}, ` +
        `but the requested budget requires spending ${comparison} $${budgetLimit}. ` +
        "Choose more affordable activities.",
    };
  }

  return {
    valid: true,
    result: {
      generated: candidate,
      stops,
      totalMinutes,
      totalCost,
    },
  };
}

export function itineraryConstraints(request: string) {
  const timeLimit = getTimeLimit(request);
  const maxMinutes = timeLimit ?? 240;
  return {
    timeLimit,
    maxMinutes,
    targetMinutes: Math.min(maxMinutes, Math.max(20, Math.floor(maxMinutes * 0.9))),
    minimumActivityMinutes: maxMinutes <= 45 ? 10 : 15,
    budgetLimit: getBudget(request),
    strictBudget: isStrictBudget(request),
  };
}

export const itinerarySchema = {
  type: "object",
  properties: {
    title: {
      type: "string",
    },
    tagline: {
      type: "string",
    },
    stops: {
      type: "array",
      minItems: 2,
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          place: {
            type: "string",
          },
          neighborhood: {
            type: "string",
          },
          activity: {
            type: "string",
          },
          durationMinutes: {
            type: "integer",
          },
          estimatedCostUsd: {
            type: "number",
          },
          walkMinutesToNext: {
            type: "integer",
          },
        },
        required: [
          "place",
          "neighborhood",
          "activity",
          "durationMinutes",
          "estimatedCostUsd",
          "walkMinutesToNext",
        ],
      },
    },
  },
  required: [
    "title",
    "tagline",
    "stops",
  ],
};

export function formatItinerary(validated: ValidatedItinerary) {
  const {
    generated,
    stops,
    totalMinutes,
    totalCost,
  } = validated;

  // =========================================
  // FORMAT ITINERARY
  // =========================================

  // STEP 8: Format the itinerary.
  const stopSections = stops.map(
    (stop, index) => {
      const cost =
        stop.estimatedCostUsd === 0
          ? "Free"
          : `~$${stop.estimatedCostUsd.toFixed(0)}`;

      const walk =
        stop.walkMinutesToNext > 0
          ? ` · ${stop.walkMinutesToNext} min walk`
          : "";

      return `${index + 1}. ${stop.place}
${formatDuration(stop.durationMinutes)} · ${cost}${walk}
${stop.activity}`;
    }
  );

  const guide = [
    generated.tagline,
    `${formatDuration(totalMinutes)} · ~$${totalCost.toFixed(0)} estimated`,
    ...stopSections,
  ].join("\n\n");

  const photoPlace = stops[0].place;

  const photoPlaces = [
    ...stops.map((stop) =>
      stop.place.trim()
    ),
    ...stops.map((stop) =>
      stop.neighborhood.trim()
    ),
  ];

  const uniquePhotoPlaces = Array.from(
    new Map(
      photoPlaces
        .filter(Boolean)
        .map((place) => [
          normalizePlaceName(place),
          place,
        ])
    ).values()
  );
  const title = generated.title.trim();
  return {
    title,
    guide,
    photoPlace,
    photoPlaces: uniquePhotoPlaces,
    itinerary: { title, tagline: generated.tagline, stops, totalMinutes, totalCost },
  };
}
