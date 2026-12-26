const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const {
  LiveLspClient,
  fileUri,
  sameUri,
  positionOf,
  applyTextEdits,
  workspaceEdits,
} = require("../../spec/helpers/live-lsp-client");
const { createProject, removeProject } = require("../../spec/helpers/rust-project");

const serverPath = process.env.RUST_ANALYZER_PATH;
const liveSuite = serverPath || process.env.RUST_ANALYZER_REQUIRED ? describe : describe.skip;

liveSuite("ide-rust official rust-analyzer", () => {
  let client, adapter, project, uri, initialized, registration;
  const position = (needle, offset = 0) => positionOf(project.source, needle, 0, offset);
  const documentRequest = (method, extra = {}) =>
    client.request(method, { textDocument: { uri }, ...extra });

  beforeEach(
    async () => {
      if (!serverPath) throw new Error("RUST_ANALYZER_REQUIRED needs a real RUST_ANALYZER_PATH.");
      project = createProject();
      uri = fileUri(project.filePath);
      const pkg = await lumine.packages.activatePackage("ide-rust");
      lumine.config.set("ide-rust.serverPath", serverPath);
      registration = pkg.mainModule.consumeIde({
        registerAdapter(value) {
          adapter = value;
          return { dispose() {} };
        },
        reportMissingServer() {
          throw new Error("The official rust-analyzer must start.");
        },
      });
      client = new LiveLspClient(adapter, project.rootPath);
      initialized = await client.start();
      await client.open(uri, "rust", project.source);
      // Hover can answer before rust-analyzer finishes loading its VFS. During
      // that load semantic-token requests deliberately return null, so use the
      // server's readiness signal before making semantic assertions.
      await client.waitFor(
        () =>
          client.notifications.findLast(({ method }) => method === "experimental/serverStatus")
            ?.params.quiescent,
        "Rust project loading",
      );
      await client.waitFor(
        async () =>
          (await documentRequest("textDocument/hover", { position: position("add(1", 1) }))
            ?.contents,
        "Rust project indexing",
      );
    },
    { timeout: 90000 },
  );
  afterEach(
    async () => {
      await client?.stop();
      registration?.dispose();
      lumine.config.unset("ide-rust.serverPath");
      await lumine.packages.deactivatePackage("ide-rust");
      if (project) await removeProject(project.rootPath);
    },
    { timeout: 30000 },
  );

  it(
    "runs the pinned official server and exposes only implemented switches",
    { timeout: 90000 },
    () => {
      assert.equal(initialized.serverInfo.name, "rust-analyzer");
      if (process.env.RUST_ANALYZER_EXPECTED_VERSION)
        assert.ok(
          initialized.serverInfo.version.includes(process.env.RUST_ANALYZER_EXPECTED_VERSION),
        );
      assert.equal(initialized.capabilities.typeHierarchyProvider, undefined);
      assert.equal(adapter.isFeatureAvailable("codeLens"), false);
    },
  );
  it("reports a real type mismatch through pull diagnostics", { timeout: 90000 }, async () => {
    const report = await client.waitFor(async () => {
      const result = await documentRequest("textDocument/diagnostic", {
        identifier: "rust-analyzer",
      });
      return result.items?.some(({ code }) => code === "E0308") && result;
    }, "type-mismatch diagnostics");
    const error = report.items.find(({ code }) => code === "E0308");
    assert.match(error.message, /expected i32.*str/);
    assert.equal(error.range.start.line, position('"wrong"').line);
    assert.equal(error.severity, 1);
  });
  it("completes project methods and resolves their signatures", { timeout: 90000 }, async () => {
    const result = await documentRequest("textDocument/completion", {
      position: position("point.sum", 6),
    });
    const item = result.items.find(({ label }) => label === "sum");
    assert.notEqual(item, undefined);
    assert.equal(item.kind, 2);
    assert.ok(item.textEdit.newText.includes("sum"));
    const resolved = await client.request("completionItem/resolve", item);
    assert.equal(resolved.detail, "fn(&self) -> i32");
  });
  it("serves project documentation and argument signature help", { timeout: 90000 }, async () => {
    const hover = await documentRequest("textDocument/hover", { position: position("add(1", 1) });
    assert.ok(hover.contents.value.includes("Adds two integer values."));
    assert.ok(hover.contents.value.includes("pub fn add(left: i32, right: i32) -> i32"));
    const help = await documentRequest("textDocument/signatureHelp", {
      position: position("add(1", 5),
    });
    assert.equal(help.signatures[0].label, "fn add(left: i32, right: i32) -> i32");
    assert.equal(help.signatures[0].parameters.length, 2);
    assert.equal(help.activeParameter, 0);
  });
  it("finds definitions and references across Rust modules", { timeout: 90000 }, async () => {
    const definitions = await documentRequest("textDocument/definition", {
      position: position("add(1", 1),
    });
    assert.equal(sameUri(definitions[0].targetUri, uri), true);
    assert.deepEqual(definitions[0].targetSelectionRange.start, position("fn add", 3));
    const references = await documentRequest("textDocument/references", {
      position: position("fn add", 4),
      context: { includeDeclaration: false },
    });
    assert.equal(references.length, 2);
    assert.equal(
      references.some((item) =>
        sameUri(item.uri, fileUri(path.join(project.rootPath, "src", "model.rs"))),
      ),
      true,
    );
  });
  it(
    "renames both the declaration and calls in different modules",
    { timeout: 90000 },
    async () => {
      const prepared = await documentRequest("textDocument/prepareRename", {
        position: position("fn add", 4),
      });
      assert.notEqual(prepared.range || prepared, undefined);
      const edits = await documentRequest("textDocument/rename", {
        position: position("fn add", 4),
        newName: "combine",
      });
      const renamed = applyTextEdits(project.source, workspaceEdits(edits, uri));
      assert.ok(renamed.includes("pub fn combine(left:"));
      assert.ok(renamed.includes("let count = combine(1, 2)"));
      const modelUri = fileUri(path.join(project.rootPath, "src", "model.rs"));
      assert.ok(
        applyTextEdits(project.model, workspaceEdits(edits, modelUri)).includes(
          "crate::combine(self.x, self.y)",
        ),
      );
    },
  );
  it("returns document symbols and indexed workspace symbols", { timeout: 90000 }, async () => {
    const symbols = await documentRequest("textDocument/documentSymbol");
    assert.ok(symbols.map(({ name }) => name).includes("caller"));
    assert.ok(symbols.find(({ name }) => name === "add").detail.includes("i32"));
    const workspace = await client.request("workspace/symbol", { query: "Point" });
    assert.equal(
      workspace.some(({ name, location }) => name === "Point" && location.uri.endsWith("model.rs")),
      true,
    );
  });
  it("formats Rust code using the installed rustfmt", { timeout: 90000 }, async () => {
    const edits = await documentRequest("textDocument/formatting", {
      options: { tabSize: 4, insertSpaces: true },
    });
    assert.ok(edits.length > 0);
    const formatted = applyTextEdits(project.source, edits);
    assert.ok(formatted.includes("-> i32 {\n    left + right\n}"));
    assert.ok(formatted.includes('pub fn wrong() -> i32 {\n    "wrong"\n}'));
  });
  it("provides inferred type and parameter-name hints", { timeout: 90000 }, async () => {
    const hints = await documentRequest("textDocument/inlayHint", {
      range: { start: { line: 0, character: 0 }, end: { line: 13, character: 0 } },
    });
    const labels = hints.map(({ label }) =>
      typeof label === "string" ? label : label.map(({ value }) => value).join(""),
    );
    assert.ok(labels.includes(": i32"));
    assert.ok(labels.includes("left:"));
    assert.ok(labels.includes(": Point"));
  });
  it("resolves and applies an actual inline-variable refactoring", { timeout: 90000 }, async () => {
    const actions = await documentRequest("textDocument/codeAction", {
      range: { start: position("let count", 4), end: position("let count", 9) },
      context: { diagnostics: [] },
    });
    const action = actions.find(({ title }) => title === "Inline variable");
    assert.notEqual(action, undefined);
    const resolved = await client.request("codeAction/resolve", action);
    assert.equal(resolved.command, undefined);
    const changed = applyTextEdits(project.source, workspaceEdits(resolved.edit, uri));
    assert.ok(!changed.includes("let count"));
    assert.ok(changed.includes("Point { x: add(1, 2), y: 0 }"));
  });
  it("classifies actual function declarations as semantic tokens", { timeout: 90000 }, async () => {
    const tokens = await documentRequest("textDocument/semanticTokens/full");
    const legend = initialized.capabilities.semanticTokensProvider.legend;
    const rows = project.source.split("\n");
    let line = 0,
      character = 0;
    const decoded = [];
    for (let index = 0; index < tokens.data.length; index += 5) {
      const [deltaLine, deltaCharacter, length, type, modifiers] = tokens.data.slice(
        index,
        index + 5,
      );
      line += deltaLine;
      character = deltaLine ? deltaCharacter : character + deltaCharacter;
      decoded.push({
        text: rows[line].slice(character, character + length),
        type: legend.tokenTypes[type],
        declaration: !!(modifiers & (1 << legend.tokenModifiers.indexOf("declaration"))),
      });
    }
    assert.ok(
      decoded.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.text, "add") &&
          isDeepStrictEqual(item.type, "function") &&
          isDeepStrictEqual(item.declaration, true),
      ),
    );
    assert.ok(
      decoded.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.text, "sum") &&
          isDeepStrictEqual(item.type, "method"),
      ),
    );
  });
  it("finds callers using the returned call-hierarchy item", { timeout: 90000 }, async () => {
    const items = await documentRequest("textDocument/prepareCallHierarchy", {
      position: position("fn add", 4),
    });
    assert.equal(items[0].name, "add");
    const incoming = await client.request("callHierarchy/incomingCalls", { item: items[0] });
    assert.deepEqual(incoming.map(({ from }) => from.name).sort(), ["caller", "sum"]);
    assert.equal(
      incoming.every(({ fromRanges }) => fromRanges.length === 1),
      true,
    );
  });
});

liveSuite("ide-rust through the real ide service", () => {
  let project, editor, service, originalPaths;

  beforeEach(
    async () => {
      project = createProject();
      originalPaths = lumine.project.getPaths();
      await lumine.packages.activatePackage("ide-rust");
      lumine.config.set("ide-rust.serverPath", serverPath);
      const clientPackage = await lumine.packages.activatePackage("ide");
      service = clientPackage.mainModule.provideIde();
      await lumine.packages.activatePackage("language-rust");
      lumine.project.setPaths([project.rootPath]);
      editor = await lumine.workspace.open(project.filePath);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.rust"));
    },
    { timeout: 90000 },
  );
  afterEach(
    async () => {
      lumine.config.unset("ide-rust.features.hover");
      for (const session of service?.getSessions() || [])
        if (session.adapter.id === "ide-rust") await service.stop(session);
      for (const item of lumine.workspace.getTextEditors())
        if (item.getPath()?.startsWith(project.rootPath)) item.destroy();
      lumine.project.setPaths(originalPaths);
      await lumine.packages.deactivatePackage("ide-rust");
      await lumine.packages.deactivatePackage("ide");
      lumine.config.unset("ide-rust.serverPath");
      await removeProject(project.rootPath);
    },
    { timeout: 30000 },
  );

  it(
    "routes Rust requests, honors feature switches and applies project renames",
    { timeout: 90000 },
    async () => {
      const waitFor = async (check, label) => {
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
          try {
            const value = await check();
            if (value) return value;
          } catch (error) {
            if (![-32801, -32802].includes(error.code)) throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`${label} timed out.`);
      };
      const session = await waitFor(
        () => service.activeSessionForFeature(editor, "textDocument/hover", "hover"),
        "Rust session",
      );
      assert.equal(session.adapter.id, "ide-rust");
      const uri = fileUri(project.filePath);
      const params = { textDocument: { uri }, position: positionOf(project.source, "add(1", 0, 1) };
      const hover = await waitFor(
        () => session.request("textDocument/hover", params),
        "Rust hover through ide",
      );
      assert.ok(hover.contents.value.includes("Adds two integer values."));
      lumine.config.set("ide-rust.features.hover", false);
      assert.equal(
        await service.activeSessionForFeature(editor, "textDocument/hover", "hover"),
        null,
      );
      lumine.config.set("ide-rust.features.hover", true);
      assert.equal(
        await service.activeSessionForFeature(editor, "textDocument/hover", "hover"),
        session,
      );
      assert.equal(
        await service.activeSessionForFeature(editor, "textDocument/codeLens", "codeLens"),
        null,
      );
      const renameTarget = {
        textDocument: { uri },
        position: positionOf(project.source, "fn add", 0, 4),
      };
      const modelUri = fileUri(path.join(project.rootPath, "src", "model.rs"));
      await waitFor(async () => {
        const references = await session.request("textDocument/references", {
          ...renameTarget,
          context: { includeDeclaration: false },
        });
        return references?.some((reference) => sameUri(reference.uri, modelUri));
      }, "Rust references across modules through ide");
      const edits = await session.request("textDocument/rename", {
        ...renameTarget,
        newName: "combine",
      });
      const applied = await service.applyWorkspaceEdit(edits, "Rename Rust function", session);
      if (!applied) {
        throw new Error(
          `Rust workspace edit was refused: ${lumine.notifications
            .getNotifications()
            .map((notification) => notification.getDetail())
            .join("; ")}`,
        );
      }
      assert.ok(editor.getText().includes("pub fn combine(left:"));
      assert.ok(editor.getText().includes("combine(1, 2)"));
      const modelEditor = lumine.workspace
        .getTextEditors()
        .find((item) => item.getPath()?.endsWith(`${path.sep}model.rs`));
      assert.ok(modelEditor.getText().includes("crate::combine(self.x, self.y)"));
    },
  );
});
