export type NotistVirtualUriScheme = "notist-builtin" | "notist-git";

export interface ParsedNotistVirtualUri {
  scheme: NotistVirtualUriScheme;
  uri: string;
  /** File basename (e.g. `agents.not`, `lib.not`) */
  name: string;
  /** Display folder path for breadcrumbs (e.g. `notist-builtin/notist/exp`) */
  folder: string;
  /** Full display path (`folder/name`) */
  displayPath: string;
}

export function isNotistVirtualUri(uri: string): boolean {
  return uri.startsWith("notist-builtin://") || uri.startsWith("notist-git://");
}

/**
 * Parses a read-only Notist virtual URI (`notist-builtin:///...` or
 * `notist-git:///...`) into human-readable breadcrumb segments and basename.
 */
export function parseNotistVirtualUri(
  uri: string,
): ParsedNotistVirtualUri | null {
  let scheme: NotistVirtualUriScheme;
  if (uri.startsWith("notist-builtin://")) {
    scheme = "notist-builtin";
  } else if (uri.startsWith("notist-git://")) {
    scheme = "notist-git";
  } else {
    return null;
  }

  let pathname: string;
  try {
    const parsed = new URL(uri);
    pathname = parsed.pathname;
  } catch {
    return null;
  }

  const segments = pathname
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });

  if (segments.length === 0) return null;

  const name = segments[segments.length - 1];
  const parentSegments = [scheme, ...segments.slice(0, -1)];
  const folder = parentSegments.join("/");
  return {
    scheme,
    uri,
    name,
    folder,
    displayPath: `${folder}/${name}`,
  };
}
