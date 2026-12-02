import { lookupSideQuestPhoto } from "@/lib/sidequest/wikimedia-cover";

export async function GET(request: Request) {
  const place = new URL(request.url).searchParams.get("place")?.trim();
  if (!place || place.length > 120) {
    return Response.json({ error: "Invalid place." }, { status: 400 });
  }

  try {
    return Response.json({ photo: await lookupSideQuestPhoto(place, AbortSignal.timeout(12_000)) });
  } catch {
    console.warn("SideQuest Wikimedia lookup did not complete");
    return Response.json({ photo: null });
  }
}
