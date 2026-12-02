import "server-only";

import { createClient as createPrivilegedClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase-server";

export function candidatesEnabled() {
  return process.env.SIDEQUEST_CONSUMER_CANDIDATES === "1";
}

export async function candidateAccess() {
  if (!candidatesEnabled()) {
    return { response: Response.json({ error: "Itinerary candidates are unavailable." }, { status: 404 }) };
  }

  const session = await createClient();
  const { data: { user }, error } = await session.auth.getUser();
  if (error || !user) {
    return { response: Response.json({ error: "Please sign in to use itinerary candidates." }, { status: 401 }) };
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error("SideQuest candidate database configuration is missing", {
      supabaseUrlConfigured: Boolean(url),
      serverCredentialConfigured: Boolean(key),
    });
    return { response: Response.json({ error: "Itinerary generation is missing server configuration." }, { status: 503 }) };
  }

  const db = createPrivilegedClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }) },
  });
  return { db, user };
}
