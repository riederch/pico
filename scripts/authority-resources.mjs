import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Welche Ressourcen das Home hinter seinen zwei Sammelrufen beantwortet -
 * einmal gelesen, statt in jedem Leser neu (Befund B295).
 *
 * `check-authority-resources`, `check-link-reachability` und `link:walk` lasen
 * dafür je mit eigener Kopie fest `app.ts`. Als die Verzweigung in ein Modul
 * daneben zog, hätte eine der drei die Ressourcen still aus der Zählung
 * verloren. Hier wird jede Quelle des Kerns gelesen, und ein Sammelruf, den
 * keine oder mehr als eine definiert, ist ein Fehler und keine leere Menge.
 */
const coreSources = join(fileURLToPath(new URL('..', import.meta.url)), 'apps', 'core', 'src');
const dispatchers = { list: 'executeHomeAuthorityList', submit: 'executeHomeAuthoritySubmit' };

export function picoServedAuthorityResources() {
  const sources = readdirSync(coreSources)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => readFileSync(join(coreSources, name), 'utf8'));
  return Object.fromEntries(Object.entries(dispatchers).map(([kind, name]) => {
    const bodies = sources.flatMap((source) =>
      [...source.matchAll(new RegExp(`function ${name}\\(([\\s\\S]*?)\\n  \\}`, 'gu'))]);
    const resources = bodies.flatMap(([, body]) =>
      [...body.matchAll(/case '(\w+)':/gu)].map(([, resource]) => resource));
    if (bodies.length !== 1 || resources.length === 0) {
      throw new Error(
        `Expected exactly one \`${name}\` with named resources in apps/core/src, found `
        + `${bodies.length} with ${resources.length}. Reading nothing would look like a pass.`,
      );
    }
    return [kind, resources];
  }));
}
