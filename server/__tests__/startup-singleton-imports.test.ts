import { readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";

interface ImportGraph {
  staticImports: string[];
  dynamicImports: string[];
}

async function readImportGraph(relativePath: string): Promise<ImportGraph> {
  const sourceText = await readFile(path.resolve(relativePath), "utf8");
  const sourceFile = ts.createSourceFile(
    relativePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const staticImports: string[] = [];
  const dynamicImports: string[] = [];

  function visit(node: ts.Node): void {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      staticImports.push(node.moduleSpecifier.text);
    }

    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      dynamicImports.push(node.arguments[0].text);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { staticImports, dynamicImports };
}

/**
 * Modules `server/index.ts` may `import()`: each entry says why a lazy import
 * cannot fork process-wide startup state. Every other module the file imports
 * (statically or dynamically) is guarded and must stay in the static graph.
 *
 * Guarded is the default on purpose: a new stateful singleton is protected
 * without anyone remembering to add it to a list, and the only way out is an
 * exemption here, with a reason, in data (#80).
 */
const LAZY_IMPORT_EXEMPTIONS: Record<string, string> = {
  express: "HTTP framework; no startup singleton is shared through index.ts",
  http: "Node builtin; createServer is a factory",
  "./config/deployment": "deployment config readers; pure environment reads",
  "./middleware/security": "createSecurityHeaders() factory; no exported singleton",
  "./middleware/base-path": "createBasePathListener() factory; no exported singleton",
  "./middleware/request-logging": "requestLoggingMiddleware() factory; no exported singleton",
  "./openapi": "registerSwaggerRoutes(app, config) registration helper",
  "./static": "serveStatic(app, options) registration helper",
  "./vite": "dev-only lazy Vite middleware; imported once in the dev branch",
  "./protocols/sparkplug-b": "lazy adapter; imported once at startup, no static consumer",
  "./protocols/iec61850-goose": "lazy adapter; imported once at startup, no static consumer",
  "./protocols/opcua-server/runtime": "lazy adapter; imported once at startup, no static consumer",
  "./protocols/modbus-server": "lazy adapter; imported once at startup, no static consumer",
  "./protocols/dnp3-outstation": "lazy adapter; imported once at startup, no static consumer",
};

const guardedImports = (graph: ImportGraph): string[] =>
  [...new Set([...graph.staticImports, ...graph.dynamicImports])].filter(
    (specifier) => !(specifier in LAZY_IMPORT_EXEMPTIONS),
  );

describe("startup singleton module identity", () => {
  // Hand-maintained lists kept for these files (#80 only reconciles
  // server/index.ts). Presence is not asserted: an import removed honestly
  // must not fail the suite; a dynamic import of a listed module still must.
  test.each([
    {
      file: "server/health/index.ts",
      modules: [
        "../scaling/upgrade-runtime",
        "../simulator",
        "../scaling/federation-runtime",
        "../gateway/store-and-forward",
        "../gateway/store-and-forward-runtime",
        "../bridge",
        "../scaling/horizontal-runtime",
      ],
    },
    {
      file: "server/gateway/index.ts",
      modules: ["./store-and-forward"],
    },
  ])("$file never imports a stateful startup module dynamically", async ({
    file,
    modules,
  }) => {
    const graph = await readImportGraph(file);

    // With tsx on Node 20, import() can evaluate a second copy of a module
    // already loaded by the static CJS graph. Startup initializers and serving
    // consumers must therefore use static imports for every shared singleton.
    expect(
      graph.dynamicImports.filter((specifier) => modules.includes(specifier)),
    ).toEqual([]);
  });

  describe("server/index.ts", () => {
    test("no guarded startup module is imported dynamically", async () => {
      const graph = await readImportGraph("server/index.ts");
      expect(
        graph.dynamicImports.filter((specifier) =>
          guardedImports(graph).includes(specifier),
        ),
      ).toEqual([]);
    });

    test("at least 11 startup modules stay guarded (floor)", async () => {
      // The pre-#80 hand list held 11 modules. Pin a floor so a broken scan or
      // a mass exemption cannot make the guard vacuous.
      const graph = await readImportGraph("server/index.ts");
      const guardedStatic = graph.staticImports.filter(
        (specifier) => !(specifier in LAZY_IMPORT_EXEMPTIONS),
      );
      expect(guardedStatic.length).toBeGreaterThanOrEqual(11);
    });

    test("every exemption carries a reason", () => {
      const unexplained = Object.entries(LAZY_IMPORT_EXEMPTIONS).filter(
        ([, reason]) => reason.trim().length === 0,
      );
      expect(unexplained).toEqual([]);
    });
  });
});
