import { GoogleGenAI } from "@google/genai";
import { candidateAccess } from "@/lib/itinerary/candidate-access";
import { generateCandidates } from "@/lib/itinerary/candidate-pipeline";
import { itineraryConstraints } from "@/lib/itinerary/itinerary";
import { InvalidItineraryMix, loadActiveItineraryMix } from "@/lib/itinerary/configuration";

export const maxDuration = 300;

export async function POST(request: Request) {
  // Leave time to finalize traces and return the completed candidates.
  const deadline = AbortSignal.timeout(240_000);
  let stage = "session";
  try {
    const access = await candidateAccess();
    if (access.response) return access.response;

    const body = await request.json().catch(() => null);
    const userRequest = typeof body?.request === "string" ? body.request.trim() : "";
    if (!userRequest || userRequest.length < 10 || userRequest.length > 500) {
      return Response.json({ error: "Enter a request between 10 and 500 characters." }, { status: 400 });
    }

    if ("mixId" in body) {
      return Response.json({ error: "The itinerary mix is selected by the server." }, { status: 400 });
    }

    const constraints = itineraryConstraints(userRequest);
    if (constraints.maxMinutes < 30) {
      return Response.json({ error: "Please allow at least 30 minutes for your SideQuest." }, { status: 400 });
    }

    stage = "active_mix";
    const active = await loadActiveItineraryMix(access.db);
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error("SideQuest Gemini credential is missing");
      return Response.json({ error: "Itinerary generation is missing server configuration." }, { status: 503 });
    }

    stage = "generation";
    const ai = new GoogleGenAI({ apiKey, httpOptions: { retryOptions: { attempts: 1 } } });
    const result = await generateCandidates(
      access.db, active, access.user.id, userRequest, constraints, deadline, (params) => ai.models.generateContent(params),
    );
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("SideQuest candidate request failed", {
      stage,
      ...(error instanceof InvalidItineraryMix ? { reason: error.message } : {}),
    });
    return Response.json({ error: "The configured itinerary pipeline is unavailable. Please try again later." }, { status: 503 });
  }
}
