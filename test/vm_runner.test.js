import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WASI } from "node:wasi";
import { RubyVM } from "@ruby/wasm-wasi";
import { DefaultRubyVM } from "@ruby/wasm-wasi/dist/node";
import { createRubyVM, resolveRubyWasmBinary } from "../src/vm.js";
import { registerResolverBridge } from "../src/resolver.js";
import { runSpecs } from "../src/runner.js";

test("resolveRubyWasmBinary: provides a helpful error when resolution fails", () => {
  const resolutionError = new Error("Cannot find module");

  assert.throws(
    () => resolveRubyWasmBinary(() => { throw resolutionError; }),
    (error) => {
      assert.match(error.message, /Ruby WASM binary could not be resolved/);
      assert.match(error.message, /Please run npm install first/);
      assert.equal(error.cause, resolutionError);
      return true;
    }
  );
});

test("createRubyVM: initializes WASM VM instance and require hook", async () => {
  const vm = await createRubyVM();
  assert.ok(vm);
  const result = vm.eval("1 + 1").toJS();
  assert.equal(result, 2);
  assert.match(vm.eval("RUBY_VERSION").toJS(), /^4\.0\./);
});

test("runSpecs: returns 0 exit code for passing specs", async () => {
  const vm = await createRubyVM();
  const stdoutBefore = vm.eval("$stdout.object_id").toJS();
  const stderrBefore = vm.eval("$stderr.object_id").toJS();
  const exitCode = await runSpecs(vm, ["test/fixtures/success_spec.rb"], { silent: true });
  assert.equal(exitCode, 0);
  assert.equal(vm.eval("$stdout.object_id").toJS(), stdoutBefore);
  assert.equal(vm.eval("$stderr.object_id").toJS(), stderrBefore);
});

test("runSpecs: returns non-zero exit code for failing specs", async () => {
  const vm = await createRubyVM();
  const exitCode = await runSpecs(vm, ["test/fixtures/failure_spec.rb"], { silent: true });
  assert.notEqual(exitCode, 0);
});

test("runSpecs: allows specs to await JavaScript promises", async () => {
  const vm = await createRubyVM();
  const exitCode = await runSpecs(vm, ["test/fixtures/async_spec.rb"], { silent: true });
  assert.equal(exitCode, 0);
});

async function createVMWithEmbeddedFeatures(features, hostFeatures, preferEmbedded = true) {
  const wasm = fs.readFileSync(resolveRubyWasmBinary());
  const { vm } = await DefaultRubyVM(await WebAssembly.compile(wasm));
  registerResolverBridge();
  const resolve = globalThis.resolveRubyModule;
  globalThis.resolveRubyModule = (name) => {
    if (Object.hasOwn(hostFeatures, name)) {
      return JSON.stringify({ file_path: `/host/${name}.rb`, code: hostFeatures[name] });
    }
    return resolve(name);
  };
  vm.eval(`
    require "json"
    EMBEDDED_TEST_FEATURES = JSON.parse(${JSON.stringify(JSON.stringify(features))})
    module EmbeddedTestLoader
      def require(name)
        source = EMBEDDED_TEST_FEATURES[name.to_s]
        return super unless source
        @embedded_test_loaded ||= {}
        return false if @embedded_test_loaded[name.to_s]
        eval(source, TOPLEVEL_BINDING, "/embedded/#{name}.rb")
        @embedded_test_loaded[name.to_s] = true
        $LOADED_FEATURES << "/embedded/#{name}.rb"
        true
      end
    end
    Kernel.prepend(EmbeddedTestLoader)
    RSPEC_WASM_PREFER_EMBEDDED = ${preferEmbedded}
  `);
  vm.eval(fs.readFileSync(new URL("../src/require_hook.rb", import.meta.url), "utf-8"));
  return vm;
}

test("custom WASM: prefers embedded features and falls back to host files", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    { collision: 'COLLISION_SOURCE = "embedded"' },
    { collision: 'COLLISION_SOURCE = "host"', host_only: 'HOST_ONLY = 42' }
  );
  assert.equal(vm.eval('require "collision"; COLLISION_SOURCE').toJS(), "embedded");
  assert.equal(vm.eval('require "host_only"; HOST_ONLY').toJS(), 42);
  assert.equal(vm.eval('require "collision"').toJS(), false);
  assert.equal(vm.eval('require "host_only"').toJS(), false);
});

test("bundled WASM: keeps host-first resolution", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    { collision: 'COLLISION_SOURCE = "embedded"' },
    { collision: 'COLLISION_SOURCE = "host"' },
    false
  );
  assert.equal(vm.eval('require "collision"; COLLISION_SOURCE').toJS(), "host");
});

test("custom WASM: does not hide a missing dependency or cache a failed host require", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    { broken: 'require "missing_embedded_dependency"' },
    {
      broken: 'BROKEN_FALLBACK = true',
      broken_host: '$broken_host_attempts = ($broken_host_attempts || 0) + 1; require "missing_host_dependency"',
    }
  );
  assert.equal(vm.eval(`
    begin
      require "broken"
    rescue LoadError => error
      error.path
    end
  `).toJS(), "missing_embedded_dependency");
  assert.equal(vm.eval('defined?(BROKEN_FALLBACK) == nil').toJS(), true);
  assert.equal(vm.eval(`
    2.times do
      begin
        require "broken_host"
      rescue LoadError => error
        raise unless error.path == "missing_host_dependency"
      end
    end
    $broken_host_attempts
  `).toJS(), 2);
});

test("custom WASM: keeps RSpec components on the embedded side", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    {
      "rspec/core": 'require "rspec/support"; RSPEC_TEST_CORE = "embedded"',
      "rspec/support": 'RSPEC_TEST_SUPPORT = "embedded"',
    },
    {
      "rspec/core": 'RSPEC_TEST_CORE = "host"',
      "rspec/support": 'RSPEC_TEST_SUPPORT = "host"',
      "rspec/missing": 'RSPEC_TEST_MIXED = true',
    }
  );
  assert.equal(vm.eval('require "rspec/core"; "#{RSPEC_TEST_CORE}:#{RSPEC_TEST_SUPPORT}"').toJS(), "embedded:embedded");
  assert.equal(vm.eval(`
    begin
      require "rspec/missing"
    rescue LoadError => error
      error.path
    end
  `).toJS(), "rspec/missing");
  assert.equal(vm.eval('defined?(RSPEC_TEST_MIXED) == nil').toJS(), true);
});

test("custom WASM: uses host RSpec consistently when embedded core is missing", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    { "rspec/support": 'RSPEC_TEST_SUPPORT = "embedded"' },
    {
      "rspec/core": 'require "rspec/support"; RSPEC_TEST_CORE = "host"',
      "rspec/support": 'RSPEC_TEST_SUPPORT = "host"',
    }
  );
  assert.equal(vm.eval('require "rspec/core"; "#{RSPEC_TEST_CORE}:#{RSPEC_TEST_SUPPORT}"').toJS(), "host:host");
  assert.equal(vm.eval(`
    begin
      require "rspec/missing"
    rescue LoadError => error
      error.path
    end
  `).toJS(), "rspec/missing");
});

test("custom WASM: reports a newly loaded RSpec feature correctly during core selection", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    {
      "rspec/core": 'require "rspec/support"',
      "rspec/support": 'RSPEC_TEST_SUPPORT = "embedded"',
    },
    {}
  );
  assert.equal(vm.eval('require "rspec/support"').toJS(), true);
  assert.equal(vm.eval('require "rspec/support"').toJS(), false);
});

test("custom WASM: an incomplete embedded RSpec does not fall back to host RSpec", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    { "rspec/core": 'require "rspec/support"' },
    { "rspec/core": 'RSPEC_TEST_CORE = "host"', "rspec/support": 'RSPEC_TEST_SUPPORT = "host"' }
  );
  assert.equal(vm.eval(`
    begin
      require "rspec/core"
    rescue LoadError => error
      error.path
    end
  `).toJS(), "rspec/support");
  assert.equal(vm.eval('defined?(RSPEC_TEST_CORE) == nil && defined?(RSPEC_TEST_SUPPORT) == nil').toJS(), true);
});

test("custom WASM: embedded require_relative never falls back to a host collision", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rspec-wasm-relative-"));
  const workspace = path.join(root, "workspace");
  const guest = path.join(root, "guest");
  fs.mkdirSync(path.join(workspace, "embedded"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "embedded", "rspec"), { recursive: true });
  fs.mkdirSync(path.join(guest, "rspec"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "embedded", "shared.rb"), "HOST_COLLISION = true\n");
  fs.writeFileSync(path.join(workspace, "embedded", "rspec", "direct.rb"), "HOST_DIRECT_COLLISION = true\n");
  fs.writeFileSync(path.join(guest, "rspec", "core.rb"), 'require_relative "../shared"\n');
  const previousDirectory = process.cwd();
  process.chdir(workspace);
  t.after(() => {
    process.chdir(previousDirectory);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const module = await WebAssembly.compile(fs.readFileSync(resolveRubyWasmBinary()));
  const wasi = new WASI({ version: "preview1", returnOnExit: true, preopens: { "/embedded": guest } });
  const { vm } = await RubyVM.instantiateModule({ module, wasip1: wasi });
  registerResolverBridge();
  vm.eval('$LOAD_PATH.unshift("/embedded"); RSPEC_WASM_PREFER_EMBEDDED = true');
  vm.eval(fs.readFileSync(new URL("../src/require_hook.rb", import.meta.url), "utf-8"));

  assert.equal(vm.eval(`
    begin
      require "rspec/core"
      "unexpected success"
    rescue LoadError => error
      error.path
    end
  `).toJS(), "/embedded/shared");
  assert.equal(vm.eval('defined?(HOST_COLLISION) == nil').toJS(), true);

  fs.writeFileSync(path.join(guest, "shared.rb"), 'EMBEDDED_SHARED = "embedded"\n');
  assert.equal(vm.eval('require "rspec/core"; EMBEDDED_SHARED').toJS(), "embedded");
  assert.equal(vm.eval('defined?(HOST_COLLISION) == nil').toJS(), true);
  assert.equal(vm.eval(`
    begin
      require "/embedded/rspec/direct"
      "unexpected success"
    rescue LoadError => error
      error.path
    end
  `).toJS(), "/embedded/rspec/direct");
  assert.equal(vm.eval('defined?(HOST_DIRECT_COLLISION) == nil').toJS(), true);
});

test("custom WASM: host require_relative stays on the host even when the path exists in the VM", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    { "/host/child": 'RELATIVE_SOURCE = "embedded"' },
    {
      parent: 'require_relative "child"',
      "/host/child": 'RELATIVE_SOURCE = "host"',
    }
  );
  assert.equal(vm.eval('require "parent"; RELATIVE_SOURCE').toJS(), "host");
});

test("custom WASM: embedded require_relative rejects a cached host path", async (t) => {
  const guest = fs.mkdtempSync(path.join(os.tmpdir(), "rspec-wasm-cached-host-"));
  t.after(() => fs.rmSync(guest, { recursive: true, force: true }));
  fs.writeFileSync(path.join(guest, "parent.rb"), `
    module EmbeddedParent
      def self.shared; require_relative "shared"; end
      def self.shared_rb; require_relative "shared.rb"; end
      def self.bare; require_relative "bare"; end
      def self.other; require_relative "other"; end
    end
  `);
  fs.writeFileSync(path.join(guest, "shared.rb"), 'CACHED_RELATIVE_SOURCE = "embedded"\n');
  fs.writeFileSync(path.join(guest, "bare.rb"), 'BARE_RELATIVE_SOURCE = "embedded"\n');
  fs.writeFileSync(path.join(guest, "other.rb"), 'OTHER_RELATIVE_SOURCE = "embedded"\n');

  const module = await WebAssembly.compile(fs.readFileSync(resolveRubyWasmBinary()));
  const wasi = new WASI({ version: "preview1", returnOnExit: true, preopens: { "/embedded": guest } });
  const { vm } = await RubyVM.instantiateModule({ module, wasip1: wasi });
  registerResolverBridge();
  const resolve = globalThis.resolveRubyModule;
  globalThis.resolveRubyModule = (name, exactPath) => {
    if (name === "host_shared") {
      return JSON.stringify({ file_path: "/embedded/shared.rb", code: 'CACHED_RELATIVE_SOURCE = "host"' });
    }
    if (name === "host_other") {
      return JSON.stringify({ file_path: "/embedded/other.rb", code: 'LOADED_HOST_OTHER = true' });
    }
    if (name === "host_bare") {
      return JSON.stringify({ file_path: "/embedded/bare", code: 'BARE_RELATIVE_SOURCE = "host"' });
    }
    return resolve(name, exactPath);
  };
  vm.eval('RSPEC_WASM_PREFER_EMBEDDED = true');
  vm.eval(fs.readFileSync(new URL("../src/require_hook.rb", import.meta.url), "utf-8"));
  vm.eval('require "host_shared"; require "host_bare"; require "/embedded/parent"');

  for (const [method, target, cached] of [
    ["shared", "/embedded/shared", "/embedded/shared.rb"],
    ["shared_rb", "/embedded/shared.rb", "/embedded/shared.rb"],
    ["bare", "/embedded/bare", "/embedded/bare"],
  ]) {
    const result = JSON.parse(vm.eval(`
      begin
        EmbeddedParent.${method}
        JSON.generate({ success: true })
      rescue LoadError => error
        JSON.generate({ path: error.path, message: error.message })
      end
    `).toJS());
    assert.equal(result.path, target);
    assert.equal(result.message, `require_relative target conflicts with a loaded host feature: ${cached}`);
  }
  assert.equal(vm.eval("CACHED_RELATIVE_SOURCE").toJS(), "host");
  assert.equal(vm.eval("BARE_RELATIVE_SOURCE").toJS(), "host");
  fs.unlinkSync(path.join(guest, "shared.rb"));
  assert.equal(vm.eval(`
    begin
      EmbeddedParent.shared
      "unexpected success"
    rescue LoadError => error
      error.path
    end
  `).toJS(), "/embedded/shared");
  vm.eval('load "host_other"');
  assert.equal(vm.eval('EmbeddedParent.other; OTHER_RELATIVE_SOURCE').toJS(), "embedded");
  assert.equal(vm.eval("EmbeddedParent.other").toJS(), false);
});

test("require_relative: missing host files raise LoadError with the resolved path", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rspec-wasm-missing-relative-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const parent = path.join(root, "parent.rb");
  fs.writeFileSync(parent, 'require_relative "missing"\n');
  const parentPath = fs.realpathSync(parent).replace(/\\/g, "/");

  for (const options of [{}, { wasmPath: resolveRubyWasmBinary() }]) {
    const vm = await createRubyVM({ ...options, allowOutsideRoots: true });
    const expectedPath = vm.eval(`File.expand_path("missing", File.dirname(${JSON.stringify(parentPath)}))`).toJS();
    const result = vm.eval(`
      begin
        require ${JSON.stringify(parentPath)}
        "unexpected success"
      rescue LoadError => error
        JSON.generate([error.class.name, error.path, error.message])
      end
    `).toJS();
    assert.deepEqual(JSON.parse(result), [
      "LoadError",
      expectedPath,
      `cannot load such file -- ${expectedPath}`,
    ]);
  }
});

test("custom WASM: absolute RSpec requires stay on the selected host side", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    { "/host/rspec/feature": 'RSPEC_ABSOLUTE_SOURCE = "embedded"' },
    {
      "rspec/core": 'RSPEC_TEST_CORE = "host"',
      "/host/rspec/feature": 'RSPEC_ABSOLUTE_SOURCE = "host"',
    }
  );
  assert.equal(vm.eval('require "rspec/core"; require "/host/rspec/feature"; RSPEC_ABSOLUTE_SOURCE').toJS(), "host");
});

test("custom WASM: absolute RSpec requires stay embedded while core is loading", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    { "rspec/core": 'require "/embedded/rspec/missing"' },
    { "/embedded/rspec/missing": "HOST_DIRECT_COLLISION = true" }
  );
  assert.equal(vm.eval(`
    begin
      require "rspec/core"
      "unexpected success"
    rescue LoadError => error
      error.path
    end
  `).toJS(), "/embedded/rspec/missing");
  assert.equal(vm.eval('defined?(HOST_DIRECT_COLLISION) == nil').toJS(), true);
});

test("custom WASM: host code loaded with load keeps its origin in later calls", async () => {
  const vm = await createVMWithEmbeddedFeatures(
    { "/host/child": 'RELATIVE_SOURCE = "embedded"' },
    {
      parent: 'module HostRelative; def self.child; require_relative "child"; end; end',
      "/host/child": 'RELATIVE_SOURCE = "host"',
    }
  );
  assert.equal(vm.eval('load "parent"; HostRelative.child').toJS(), true);
  assert.equal(vm.eval("RELATIVE_SOURCE").toJS(), "host");
  assert.equal(vm.eval("HostRelative.child").toJS(), false);
});

test("require_relative: rejects source paths present in both host and VM", async (t) => {
  const guest = fs.mkdtempSync(path.join(os.tmpdir(), "rspec-wasm-ambiguous-"));
  fs.writeFileSync(path.join(guest, "parent.rb"), "# VM file\n");
  t.after(() => fs.rmSync(guest, { recursive: true, force: true }));
  const module = await WebAssembly.compile(fs.readFileSync(resolveRubyWasmBinary()));
  const wasi = new WASI({ version: "preview1", returnOnExit: true, preopens: { "/embedded": guest } });
  const { vm } = await RubyVM.instantiateModule({ module, wasip1: wasi });
  registerResolverBridge();
  const resolve = globalThis.resolveRubyModule;
  globalThis.resolveRubyModule = (name, exactPath) => name === "host_parent"
    ? JSON.stringify({ file_path: "/embedded/parent.rb", code: 'require_relative "child"' })
    : resolve(name, exactPath);
  vm.eval(fs.readFileSync(new URL("../src/require_hook.rb", import.meta.url), "utf-8"));
  assert.match(vm.eval(`
    begin
      require "host_parent"
      "unexpected success"
    rescue LoadError => error
      error.message
    end
  `).toJS(), /ambiguous require_relative source/);
});

test("custom WASM: embedded RSpec runs a host spec with relative dependencies", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rspec-wasm-embedded-rspec-"));
  const workspace = path.join(root, "workspace");
  const guest = path.join(root, "guest");
  fs.mkdirSync(path.join(workspace, "spec"), { recursive: true });
  fs.mkdirSync(guest, { recursive: true });
  for (const gem of [
    "rspec-core-3.13.6",
    "rspec-expectations-3.13.5",
    "rspec-mocks-3.13.8",
    "rspec-support-3.13.7",
  ]) {
    fs.cpSync(new URL(`../vendor/gems/${gem}/lib`, import.meta.url), guest, { recursive: true });
  }
  fs.writeFileSync(path.join(workspace, "spec", "support.rb"), "RELATIVE_TEST_VALUE = 42\n");
  fs.writeFileSync(
    path.join(workspace, "spec", "example_spec.rb"),
    'require_relative "support"\nRSpec.describe("embedded RSpec") { it("loads host support") { expect(RELATIVE_TEST_VALUE).to eq(42) } }\n'
  );
  const previousDirectory = process.cwd();
  process.chdir(workspace);
  t.after(() => {
    process.chdir(previousDirectory);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const module = await WebAssembly.compile(fs.readFileSync(resolveRubyWasmBinary()));
  const wasi = new WASI({ version: "preview1", returnOnExit: true, preopens: { "/embedded": guest } });
  const { vm } = await RubyVM.instantiateModule({ module, wasip1: wasi });
  registerResolverBridge();
  vm.eval('$LOAD_PATH.unshift("/embedded"); RSPEC_WASM_PREFER_EMBEDDED = true');
  vm.eval(fs.readFileSync(new URL("../src/require_hook.rb", import.meta.url), "utf-8"));

  assert.equal(await runSpecs(vm, ["spec/example_spec.rb"], { silent: true }), 0);
  assert.equal(vm.eval('$LOADED_FEATURES.include?("/embedded/rspec/core.rb")').toJS(), true);
  assert.equal(vm.eval("RELATIVE_TEST_VALUE").toJS(), 42);
});
