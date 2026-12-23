import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { cookies } from "next/headers";

export function getServerSupabaseConfig(): { url: string; key: string } | null {
  const rawUrl = (
    process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL
  )?.trim();
  const key = (
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_ANON_KEY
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

export async function createServerSupabaseClient() {
  const cfg = getServerSupabaseConfig();
  if (!cfg) {
    return null;
  }

  const cookieStore = await cookies();

  return createServerClient(cfg.url, cfg.key, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(
        cookiesToSet: Array<{
          name: string;
          value: string;
          options?: CookieOptions;
        }>
      ) {
        try {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options)
          );
        } catch {
          // Ignored when called from a Server Component render.
        }
      },
    },
  });
}
