import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
