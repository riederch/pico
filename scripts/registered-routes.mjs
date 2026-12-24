import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Welche Routen der Kern bedient und in welche Zugangsklasse er sie stellt -
 * einmal gelesen, statt in jedem Leser neu.
 *
 * **Der Anlass** (2026-09-20, Befund B235). Drei Stellen lasen das mit einem
 * Muster, das nur Zeichenketten kennt:
 *
 *     accessClasses\.register\(\s*'([A-Z]+)',\s*'([^']+)',\s*'([^']+)'
 *     app\.(get|post|put|delete|patch)\('([^']+)'
 *
 * Eine Route, die als **Konstante** steht, fällt da hindurch. Genau eine tut
 * das seit jeher - `PICO_LINK_CONTINUITY_READ_PATH`, und sie ist `public`,
 * also ausgerechnet aus der Menge, die ein Fremder ohne alles erreicht.
 * `check-surface-classes.mjs` hat sie nie verglichen und war dabei grün.
 *
 * Ein Leser, der einen Bezeichner sieht, schlägt ihn nach. Die Konstanten
 * kommen aus `app.ts` selbst und aus dem Modul, aus dem es die beiden
 * Link-Pfade holt.
 */
const repoRoot = join(fileURLToPath(new URL('..', import.meta.url)));
const ts = createRequire(import.meta.url)('typescript');

export const picoAppSourcePath = 'apps/core/src/app.ts';
function parse(path) {
  return ts.createSourceFile(
    path,
    readFileSync(join(repoRoot, path), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
}

const verbs = new Set(['get', 'post', 'put', 'delete', 'patch']);

/** Jeder Aufruf `app.<verb>(…)` in einer Quelle. */
function routeCalls(source) {
  const calls = [];
  (function scan(node) {
    if (ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && verbs.has(node.expression.name.text)
      && node.expression.expression.getText() === 'app'
      && node.arguments.length >= 1) {
      calls.push(node);
    }
    node.forEachChild(scan);
  })(source);
  return calls;
}

const appSource = parse(picoAppSourcePath);

/** Die Nachbarn, die `app.ts` selbst holt: `./x.js` steht für `apps/core/src/x.ts`. */
const importedByApp = appSource.statements
  .filter((node) => ts.isImportDeclaration(node) && node.moduleSpecifier.text.startsWith('./'))
  .map((node) => `apps/core/src/${node.moduleSpecifier.text.slice(2).replace(/\.js$/u, '.ts')}`)
  .filter((path) => existsSync(join(repoRoot, path)));

/**
 * Wo Routen bedient werden: `app.ts` und jedes Modul, das es holt und das
 * selbst `app.<verb>(…)` ruft (Befund B290).
 *
 * **Abgeleitet und nicht aufgezählt.** Seit P8 stehen Routen neben `app.ts`,
 * und eine Liste hier wäre die, die jemand beim nächsten Schnitt vergisst.
 * `check-surface-classes` sucht Aufrufer überall ausser in diesen Dateien; ein
 * Routenmodul, das es nicht kennt, bürgt mit seiner eigenen Registrierung
 * dafür, dass jemand die Route ruft. Laut wird das nur bei Routen, die dort
 * schon als ungerufen begründet stehen - bei einer neuen bliebe es still.
 */
const routeSources = new Map([[picoAppSourcePath, appSource]]);
for (const path of new Set(importedByApp)) {
  const source = parse(path);
  if (routeCalls(source).length > 0) routeSources.set(path, source);
}
export const picoRouteSourcePaths = [...routeSources.keys()];

const constantSources = [...picoRouteSourcePaths, 'apps/core/src/link-intake-listener.ts'];

/** Jede Zeichenketten-Konstante, die einer dieser Quellen erklärt. */
function stringConstants() {
  const constants = new Map();
  for (const path of constantSources) {
    (function collect(node) {
      if (ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.initializer !== undefined
        && ts.isStringLiteralLike(node.initializer)) {
        constants.set(node.name.text, node.initializer.text);
      }
      node.forEachChild(collect);
    })(parse(path));
  }
  return constants;
}

const constants = stringConstants();
export const picoStringConstants = constants;

const valueOf = (node) => {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isIdentifier(node)) return constants.get(node.text);
  return undefined;
};

/**
 * `accessClasses.register(method, route, class)`, mit aufgelösten Bezeichnern.
 * `unreadable` sammelt, was dieser Leser nicht auflösen konnte - eine
 * Registrierung, die niemand lesen kann, ist eine Route, die niemand hält.
 */
export function picoRegisteredRoutes() {
  const registrations = [];
  const unreadable = [];
  (function scan(node) {
    if (ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'register'
      && /accessClasses$/u.test(node.expression.expression.getText())
      && node.arguments.length === 3) {
      const [method, route, accessClass] = node.arguments.map(valueOf);
      if (method !== undefined && route !== undefined && accessClass !== undefined) {
        registrations.push({ method, route, accessClass });
      } else {
        unreadable.push(node.getText().replace(/\s+/gu, ' ').slice(0, 100));
      }
    }
    node.forEachChild(scan);
  })(appSource);
  return { registrations, unreadable };
}

/**
 * `app.get('/x', …)` und Geschwister, mit aufgelösten Bezeichnern, als
 * `METHOD /pfad`.
 */
export function picoServedRoutes() {
  const served = new Set();
  const unreadable = [];
  for (const source of routeSources.values()) {
    for (const node of routeCalls(source)) {
      const route = valueOf(node.arguments[0]);
      if (route === undefined) unreadable.push(node.arguments[0].getText().slice(0, 60));
      else served.add(`${node.expression.name.text.toUpperCase()} ${route}`);
    }
  }
  return { served: [...served], unreadable };
}
