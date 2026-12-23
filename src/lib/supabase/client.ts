import { createBrowserClient } from "@supabase/ssr";

export function getSupabaseConfig(): { url: string; key: string } | null {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = (
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
  )?.trim();

  if (
    !rawUrl ||
    !key ||
    !rawUrl.startsWith("http") ||
    rawUrl.includes("your-project-id") ||
    key.includes("your-supabase-anon-key")
  ) {
    return null;
  }

  try {
    return { url: new URL(rawUrl).origin, key };
  } catch {
    return null;
  }
}

export function isSupabaseConfigured(): boolean {
  return getSupabaseConfig() !== null;
}

export function createClient() {
  const cfg = getSupabaseConfig();
  if (!cfg) {
    return null;
  }
  return createBrowserClient(cfg.url, cfg.key);
}
