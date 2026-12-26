const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const {
  createServerResolver,
  serverContext,
  installContext,
  serverApi,
} = require("../../spec/helpers/server-resolver");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gzipSync } = require("node:zlib");

describe("ide-rust adapter and server management", () => {
  let main, server, adapter, disposable, changed, scratch;
  const configure = (name, value) => {
    changed.add(name);
    lumine.config.set(`ide-rust.${name}`, value);
  };
  const register = () => {
    disposable = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose: mock.fn() };
      },
      reportMissingServer: mock.fn(),
    });
  };

  beforeEach(async () => {
    // Lifecycle teardown discards modules. Obtain every implementation from
    // the newly activated generation, never a top-level require of lib/.
    const pkg = await lumine.packages.activatePackage("ide-rust");
    main = pkg.mainModule;
    server = require("../../lib/server");
    changed = new Set();
    register();
  });
  afterEach(async () => {
    disposable?.dispose();
    for (const name of changed) lumine.config.unset(`ide-rust.${name}`);
    await lumine.packages.deactivatePackage("ide-rust");
    if (scratch) await fs.promises.rm(scratch, { recursive: true, force: true });
    scratch = null;
  });

  it("returns the service edge disposable and registers only Rust", () => {
    assert.equal(disposable.dispose.mock.callCount(), 0);
    assert.equal(adapter.id, "ide-rust");
    assert.deepEqual(adapter.grammarScopes, ["source.rust"]);
    assert.equal(adapter.languageId, "rust");
    assert.deepEqual(adapter.restartKeyPaths, ["ide-rust.serverPath", "ide-rust.toolchain"]);
    assert.equal(adapter.managedServer, undefined);
    assert.equal(adapter.installServer, server.installServer);
  });
  it("preserves server defaults and leaves unrelated configuration alone", () => {
    assert.deepEqual(adapter.getInitializationOptions(), {});
    assert.deepEqual(adapter.getSettings(), { "rust-analyzer": {} });
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });
  it("maps explicit check, Cargo and macro overrides consistently", () => {
    configure("checkOnSave", "disabled");
    configure("checkCommand", "clippy");
    configure("cargoFeatures", ["serialization"]);
    configure("cargoTarget", "wasm32-unknown-unknown");
    configure("allTargets", "disabled");
    configure("buildScripts", "disabled");
    configure("procMacros", "enabled");
    const expected = {
      checkOnSave: false,
      check: { command: "clippy" },
      cargo: {
        features: ["serialization"],
        target: "wasm32-unknown-unknown",
        allTargets: false,
        buildScripts: { enable: false },
      },
      procMacro: { enable: true },
    };
    assert.deepEqual(adapter.getInitializationOptions(), expected);
    assert.deepEqual(adapter.getSettings(), { "rust-analyzer": expected });
    configure("allFeatures", true);
    assert.equal(adapter.getInitializationOptions().cargo.features, "all");
  });
  it("maps independent inlay controls without forcing other inlay settings", () => {
    configure("typeHints", "disabled");
    configure("parameterHints", "enabled");
    assert.deepEqual(adapter.getInitializationOptions(), {
      inlayHints: { typeHints: { enable: false }, parameterHints: { enable: true } },
    });
  });
  it("does not offer unsupported type hierarchy or client-only code lenses", () => {
    const properties = require("../../package.json").configSchema.features.properties;
    assert.notEqual(properties.callHierarchy, undefined);
    assert.equal(properties.typeHierarchy, undefined);
    assert.equal(properties.codeLens, undefined);
    assert.equal(adapter.isFeatureAvailable("codeLens"), false);
    assert.equal(adapter.isFeatureAvailable("codeActions"), true);
  });
  it("publishes one useful tip with the exact package identity", () => {
    const tip = main.provideBackgroundTips();
    assert.equal(tip.packageName, "ide-rust");
    assert.equal(tip.tips.length, 1);
    assert.ok(tip.tips[0].includes("rust-src"));
  });
  it("returns independent disposables when a provider reconnects", () => {
    const first = { dispose: mock.fn() };
    const second = { dispose: mock.fn() };
    assert.equal(main.consumeIde({ registerAdapter: () => first }), first);
    assert.equal(main.consumeIde({ registerAdapter: () => second }), second);
    first.dispose();
    assert.equal(second.dispose.mock.callCount(), 0);
  });
  it("obtains the current main module after package reload", async () => {
    const previous = main;
    disposable.dispose();
    await lumine.packages.deactivatePackage("ide-rust");
    await lumine.packages.unloadPackage("ide-rust");
    lumine.packages.loadPackage("ide-rust");
    const pkg = await lumine.packages.activatePackage("ide-rust");
    main = pkg.mainModule;
    server = require("../../lib/server");
    register();
    assert.notEqual(main, previous);
    assert.equal(adapter.installServer, server.installServer);
    assert.equal(main.provideBackgroundTips().packageName, "ide-rust");
  });
  const nativeFixture = (directories) => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ide-rust-discovery-"));
    const paths = directories.map((directory) => path.join(scratch, directory));
    for (const directory of paths) fs.mkdirSync(directory);
    const binary = (directory, name) => {
      const command = path.join(directory, name + (process.platform === "win32" ? ".exe" : ""));
      fs.copyFileSync(process.execPath, command);
      fs.chmodSync(command, 0o755);
      return command;
    };
    return { paths, binary };
  };
  it("skips a broken rustup proxy and finds a working later PATH entry", async (t) => {
    const { paths, binary } = nativeFixture(["proxy", "native"]);
    const proxy = binary(paths[0], "rust-analyzer"),
      native = binary(paths[1], "rust-analyzer");
    t.mock.method(server, "probeServer", async (command) => {
      if (command === proxy) throw new Error("component not installed");
      return "native-version";
    });
    const context = serverContext({
      resolver: createServerResolver({ environment: { PATH: paths.join(path.delimiter) } }),
    });
    assert.deepEqual(await server.resolveServer(context), {
      command: native,
      args: [],
      version: "native-version",
    });
    assert.deepEqual(
      server.probeServer.mock.calls.map((call) => call.arguments).map(([command]) => command),
      [proxy, native],
    );
  });
  it("uses rustup's real binary only after PATH candidates fail", async (t) => {
    const { paths, binary } = nativeFixture(["cargo", "later", "toolchain"]);
    const rustup = binary(paths[0], "rustup"),
      analyzer = binary(paths[2], "rust-analyzer");
    t.mock.method(server, "run", async () => analyzer);
    t.mock.method(server, "probeServer", async () => "component-version");
    const stat = mock.fn(fs.promises.stat);
    const context = serverContext({
      resolver: createServerResolver({
        environment: { PATH: paths.slice(0, 2).join(path.delimiter) },
        fileSystem: { ...fs, promises: { ...fs.promises, stat } },
      }),
    });
    assert.equal((await server.resolveServer(context)).command, analyzer);
    assert.ok(
      server.run.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [rustup, ["which", "rust-analyzer"], {}]),
      ),
    );
    // Discovery and launch validation both read the selected executable.
    assert.deepEqual(
      stat.mock.calls
        .map((call) => call.arguments)
        .filter(([filename]) => /^rustup(?:\.exe)?$/.test(path.basename(filename))),
      [[rustup], [rustup]],
    );
  });
  it("treats an unavailable rustup component as a missing server", async (t) => {
    const { paths, binary } = nativeFixture(["cargo"]);
    binary(paths[0], "rustup");
    const runResult = new Error("unknown binary");
    t.mock.method(server, "run", async () => {
      throw runResult;
    });
    const context = serverContext({
      resolver: createServerResolver({ environment: { PATH: paths[0] } }),
    });
    assert.equal(await server.resolveServer(context), null);
  });
  it("reports missing servers through the client instead of inventing a notification", async (t) => {
    const missing = mock.fn();
    main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return disposable;
      },
      reportMissingServer: missing,
    });
    t.mock.method(server, "resolveServer", async () => null);
    assert.equal(await adapter.resolveServer(serverContext({ rootPath: os.tmpdir() })), null);
    const [id, options] = missing.mock.calls[0].arguments;
    assert.equal(id, "ide-rust");
    assert.equal(typeof options.description, "string");
    assert.ok(options.description.includes("rustup component add rust-analyzer"));
  });
  it("does not silently replace a broken explicitly selected executable", async (t) => {
    const probeServerResult = new Error("component not installed");
    t.mock.method(server, "probeServer", async () => {
      throw probeServerResult;
    });
    await assert.rejects(server.resolveServer(serverContext(), process.execPath), {
      message: /configured rust-analyzer could not start/,
    });
  });
  it("checks version output rather than accepting any executable", async (t) => {
    t.mock.method(server, "run", async () => "v24.18.0");
    await assert.rejects(server.probeServer(process.execPath), { message: /not a rust-analyzer/ });
  });
  it("selects a toolchain without mutating the process environment", () => {
    const previous = process.env.RUSTUP_TOOLCHAIN;
    assert.equal(server.rustEnvironment("nightly").RUSTUP_TOOLCHAIN, "nightly");
    assert.equal(server.rustEnvironment("").RUSTUP_TOOLCHAIN, undefined);
    assert.equal(process.env.RUSTUP_TOOLCHAIN, previous);
  });
  it("selects exact native release assets on supported platforms", () => {
    assert.equal(
      server.assetFor({ platform: "win32", arch: "x64" }),
      "rust-analyzer-x86_64-pc-windows-msvc.zip",
    );
    assert.equal(
      server.assetFor({ platform: "darwin", arch: "arm64" }),
      "rust-analyzer-aarch64-apple-darwin.gz",
    );
    assert.equal(
      server.assetFor({ platform: "linux", arch: "x64" }),
      "rust-analyzer-x86_64-unknown-linux-gnu.gz",
    );
    assert.equal(
      server.assetFor({ platform: "linux", arch: "x64", libc: "musl" }),
      "rust-analyzer-x86_64-unknown-linux-musl.gz",
    );
    assert.equal(server.assetFor({ platform: "linux", arch: "arm64", libc: "musl" }), null);
    assert.equal(
      server.assetFor({ platform: "linux", arch: "arm" }),
      "rust-analyzer-arm-unknown-linux-gnueabihf.gz",
    );
    assert.equal(server.assetFor({ platform: "aix", arch: "ppc64" }), null);
  });
  it("expands a verified Unix gzip and returns the managed binary", async () => {
    scratch = await fs.promises.mkdtemp(
      path.join(process.env.IDE_RUST_TEST_TMP || os.tmpdir(), "ide-rust-install-"),
    );
    const digest = `sha256:${"a".repeat(64)}`;
    const result = {
      version: "2026-09-28",
      assets: [
        {
          name: "rust-analyzer-x86_64-unknown-linux-gnu.gz",
          url: "https://example.test/server.gz",
          digest,
        },
      ],
    };
    const api = {
      setServerInstallationStatus: mock.fn(),
      latestGithubRelease: mock.fn(async () => result),
      downloadFile: mock.fn(async (_url, destination) =>
        fs.promises.writeFile(destination, gzipSync("native-server")),
      ),
      makeFileExecutable: mock.fn((filePath) => fs.promises.chmod(filePath, 0o755)),
    };
    const installed = await server.installServer(installContext({ storagePath: scratch, api }), {
      platform: "linux",
      arch: "x64",
    });
    assert.deepEqual(installed, { version: "2026-09-28", binary: "rust-analyzer" });
    assert.ok(
      api.downloadFile.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "https://example.test/server.gz",
          path.join(scratch, "rust-analyzer.gz"),
          { type: "uncompressed", digest },
        ]),
      ),
    );
    assert.equal(fs.readFileSync(path.join(scratch, installed.binary), "utf8"), "native-server");
    assert.equal(fs.existsSync(path.join(scratch, "rust-analyzer.gz")), false);
  });
  it("refuses a release without the exact binary or verification digest", async () => {
    const api = {
      setServerInstallationStatus() {},
      latestGithubRelease: async () => ({ version: "2026-09-28", assets: [] }),
      downloadFile: mock.fn(),
    };
    await assert.rejects(
      server.installServer(installContext({ storagePath: os.tmpdir(), api }), {
        platform: "linux",
        arch: "x64",
      }),
      { message: /does not contain/ },
    );
    api.latestGithubRelease = async () => ({
      version: "2026-09-28",
      assets: [{ name: "rust-analyzer-x86_64-unknown-linux-gnu.gz" }],
    });
    await assert.rejects(
      server.installServer(installContext({ storagePath: os.tmpdir(), api }), {
        platform: "linux",
        arch: "x64",
      }),
      { message: /SHA-256/ },
    );
    assert.equal(api.downloadFile.mock.callCount(), 0);
    await assert.rejects(
      server.installServer(installContext({ storagePath: os.tmpdir(), api }), {
        platform: "aix",
        arch: "ppc64",
      }),
      { message: /no managed build/ },
    );
  });
  it("installs the requested release without substituting the newest one", async () => {
    const result = { version: "2026-09-21", assets: [] };
    const api = {
      setServerInstallationStatus() {},
      latestGithubRelease: mock.fn(),
      githubReleaseByTag: mock.fn(async () => result),
    };
    await assert.rejects(
      server.installServer(
        installContext({ storagePath: os.tmpdir(), version: "2026-09-21", api }),
        { platform: "linux", arch: "x64" },
      ),
      { message: /does not contain/ },
    );
    assert.deepEqual(
      api.githubReleaseByTag.mock.calls.map((call) => call.arguments),
      [["rust-lang/rust-analyzer", "2026-09-21"]],
    );
    assert.equal(api.latestGithubRelease.mock.callCount(), 0);
  });
  it("extracts a verified Windows zip through the hub install API", async () => {
    scratch = await fs.promises.mkdtemp(
      path.join(process.env.IDE_RUST_TEST_TMP || os.tmpdir(), "ide-rust-install-"),
    );
    const digest = `sha256:${"b".repeat(64)}`;
    const api = {
      setServerInstallationStatus() {},
      latestGithubRelease: async () => ({
        version: "2026-09-28",
        assets: [
          {
            name: "rust-analyzer-x86_64-pc-windows-msvc.zip",
            url: "https://example.test/server.zip",
            digest,
          },
        ],
      }),
      downloadFile: mock.fn(async (_url, destination) =>
        fs.promises.writeFile(path.join(destination, "rust-analyzer.exe"), "native-server"),
      ),
      makeFileExecutable: mock.fn((filePath) => fs.promises.chmod(filePath, 0o755)),
    };
    assert.deepEqual(
      await server.installServer(installContext({ storagePath: scratch, api }), {
        platform: "win32",
        arch: "x64",
      }),
      { version: "2026-09-28", binary: "rust-analyzer.exe" },
    );
    assert.ok(
      api.downloadFile.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "https://example.test/server.zip",
          scratch,
          {
            type: "zip",
            digest,
          },
        ]),
      ),
    );
  });
  it("looks up the newest stable release through the hub", async () => {
    const result = { version: "2026-09-28" };
    const api = {
      latestGithubRelease: mock.fn(async () => result),
    };
    assert.equal(await server.latestServerVersion(serverApi(api)), "2026-09-28");
    assert.ok(
      api.latestGithubRelease.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["rust-lang/rust-analyzer"]),
      ),
    );
  });
});
