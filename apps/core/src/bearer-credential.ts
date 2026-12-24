import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Was in einem `Authorization`-Kopf steht, und ob es das erwartete Token ist.
 *
 * Aus `app.ts` herausgezogen (Reviewpaket P8, Befund B287): die HTTP-Flaeche
 * und der Live-Kanal lesen dasselbe Kreditiv, und jede von beiden soll es von
 * hier lesen statt aus einer Datei, in der auch alles andere steht. Welche
 * Vollmacht ein Kreditiv hat, entscheidet weiter der Aufrufer.
 */
export function isBearerTokenAuthorized(authorizationHeader: string | string[] | undefined, expectedToken: string): boolean {
  const providedToken = readBearerCredential(authorizationHeader);

  if (providedToken === undefined) {
    return false;
  }

  return secureTokenEquals(providedToken, expectedToken);
}

// The raw bearer credential, which is either the static token or an operator
// session; the caller decides which authority it resolves to.
export function readBearerCredential(authorizationHeader: string | string[] | undefined): string | undefined {
  if (typeof authorizationHeader !== 'string') {
    return undefined;
  }

  const prefix = 'Bearer ';
  if (!authorizationHeader.startsWith(prefix)) {
    return undefined;
  }

  const credential = authorizationHeader.slice(prefix.length);

  return credential === '' ? undefined : credential;
}

function secureTokenEquals(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left, 'utf8').digest();
  const rightDigest = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(leftDigest, rightDigest);
}
