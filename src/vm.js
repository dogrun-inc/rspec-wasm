import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { DefaultRubyVM } from "@ruby/wasm-wasi/dist/node";
import { registerResolverBridge, PACKAGE_ROOT } from "./resolver.js";

const require = createRequire(import.meta.url);
const RUBY_WASM_BINARY = "@ruby/4.0-wasm-wasi/dist/ruby+stdlib.wasm";

export function resolveRubyWasmBinary(resolve = require.resolve) {
  try {
    return resolve(RUBY_WASM_BINARY);
  } catch (cause) {
    throw new Error(
      `Ruby WASM binary could not be resolved (${RUBY_WASM_BINARY}). Please run npm install first.`,
      { cause }
    );
  }
}

/**
 * Initializes Ruby VM with `@ruby/wasm-wasi` and registers CustomRequireHook from src/require_hook.rb
 * @param {Object} [options] VM options
 * @param {boolean} [options.allowOutsideRoots=false] Allow Ruby modules outside the workspace and package roots
 * @param {string} [options.wasmPath] Custom WASM path, relative to the workspace root
 * @returns {Promise<import("@ruby/wasm-wasi").RubyVM>} Initialized Ruby VM instance
 */
export async function createRubyVM(options = {}) {
  // Ensure JS bridge is registered for Ruby VM interop
  registerResolverBridge(options);

  if (options.wasmPath !== undefined &&
      (typeof options.wasmPath !== "string" || options.wasmPath.trim().length === 0)) {
    throw new TypeError("wasmPath must be a non-empty string.");
  }
  const binaryPath = options.wasmPath === undefined
    ? resolveRubyWasmBinary()
    : path.resolve(process.cwd(), options.wasmPath);

  if (!fs.existsSync(binaryPath)) {
    if (options.wasmPath !== undefined) {
      throw new Error(`Custom Ruby WASM binary not found: ${binaryPath}`);
    }
    throw new Error(
      `Ruby WASM binary not found at ${binaryPath}. Please run npm install first.`
    );
  }

  const binary = fs.readFileSync(binaryPath);
  const module = await WebAssembly.compile(binary);
  const { vm } = await DefaultRubyVM(module);

  // Load and evaluate CustomRequireHook from src/require_hook.rb
  const hookPath = path.join(PACKAGE_ROOT, "src", "require_hook.rb");
  const hookCode = fs.readFileSync(hookPath, "utf-8");
  if (options.wasmPath !== undefined) {
    vm.eval("RSPEC_WASM_PREFER_EMBEDDED = true");
  }
  vm.eval(hookCode);

  return vm;
}
