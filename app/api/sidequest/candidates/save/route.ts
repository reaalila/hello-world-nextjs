import { candidateAccess } from "@/lib/itinerary/candidate-access";
import { validateCandidateEdits } from "@/lib/itinerary/candidate-edits";
import { CONSUMER_CANDIDATE_MODE } from "@/lib/itinerary/candidate-pipeline";

import { lookupSideQuestPhoto } from "@/lib/sidequest/wikimedia-cover";

export const maxDuration = 30;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

type OwnedOutput = {
  itinerary: unknown;
  sidequest_id: string | null;
  run: { request: { user_request: string } };
};

export async function POST(request: Request) {
  try {
    const access = await candidateAccess();
    if (access.response) return access.response;

    const body = await request.json().catch(() => null);
    const { outputId, title, guide } = body ?? {};
    if (typeof outputId !== "string" || !uuid.test(outputId) ||
        typeof title !== "string" || !title.trim() || title.length > 200 ||
        typeof guide !== "string" || !guide.trim() || guide.length > 60000) {
      return Response.json({ error: "Invalid candidate or itinerary edits." }, { status: 400 });
    }

    const { db, user } = access;
    const { data: output, error: readError } = await db.from("generated_outputs")
      .select("itinerary,sidequest_id,run:prompt_chain_runs!inner(request:generation_requests!inner(user_request))")
      .eq("id", outputId)
      .eq("run.status", "succeeded")
      .eq("run.request.requester_id", user.id)
      .eq("run.request.request_constraints->>mode", CONSUMER_CANDIDATE_MODE)
      .in("run.request.status", ["succeeded", "partially_succeeded"])
      .abortSignal(AbortSignal.timeout(5000))
      .maybeSingle()
      .overrideTypes<OwnedOutput, { merge: false }>();
    if (readError) throw new Error("Candidate lookup failed.");
    if (!output) return Response.json({ error: "Candidate unavailable." }, { status: 404 });

    const edits = validateCandidateEdits(output.itinerary, output.run.request.user_request, title, guide);
    if (!edits) {
      return Response.json({
        error: "Keep the estimate, numbered stops, and stop details. Use up to six words in the tagline and 12–25 words per activity.",
      }, { status: 422 });
    }

    let cover = null;
    if (!output.sidequest_id) {
      const deadline = AbortSignal.timeout(18_000);
      try {
        for (const place of edits.photoPlaces) {
          if (place.length > 120) continue;
          cover = await lookupSideQuestPhoto(place, deadline, true);
          if (cover) break;
        }
      } catch {
        return Response.json({ error: "Cover photo lookup did not complete. Please retry saving." }, { status: 503 });
      }
      if (!cover) {
        return Response.json({ error: "No reusable cover photo with attribution was found for this itinerary. Choose another candidate." }, { status: 422 });
      }
    }

    const { data: saved, error: saveError } = await db.rpc("save_consumer_sidequest_candidate_with_cover", {
      candidate_id: outputId,
      actor_id: user.id,
      edited_title: edits.title,
      edited_guide: edits.guide,
      cover_photo: cover,
    }).abortSignal(AbortSignal.timeout(5000)).single().overrideTypes<{
      sidequest_id: string; title: string; guide: string; is_published: boolean; photo: unknown;
    }, { merge: false }>();

    if (saveError?.code === "P0002") return Response.json({ error: "Candidate unavailable." }, { status: 404 });
    if (saveError?.code === "PGRST202") {
      console.error("SideQuest cover-aware save RPC is unavailable");
      return Response.json({ error: "Saving with a cover is not configured on this server yet." }, { status: 503 });
    }
    if (saveError || !saved) throw new Error("Candidate save failed.");

    return Response.json({
      sidequest: {
        id: saved.sidequest_id, title: saved.title, guide: saved.guide,
        photoPlace: edits.photoPlace, photoPlaces: edits.photoPlaces, eventIds: [],
      },
      published: saved.is_published,
      photo: saved.photo,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "Could not save your SideQuest. Please try again." }, { status: 503 });
  }
}
