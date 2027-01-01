**RSpec runner for ruby.wasm**

# rspec-wasm

> Run native RSpec tests directly on ruby.wasm without embedding Ruby in JavaScript.

[English](README.md) | [日本語](README-ja.md)

[![Node.js](https://img.shields.io/badge/Node.js-18+-417E38?logo=Node.js&logoColor=white)](https://nodejs.org/)
[![Default Ruby 4.1](https://img.shields.io/badge/Ruby-default%204.1-CC342D?logo=ruby&logoColor=white)](https://www.ruby-lang.org/)
[![ruby.wasm 2.x](https://img.shields.io/badge/ruby.wasm-2.x-654FF0?logo=webassembly&logoColor=white)](https://github.com/ruby/ruby.wasm)
[![RSpec 3.13](https://img.shields.io/badge/RSpec-3.13-E9573F)](https://rspec.info/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## Why rspec-wasm?

Traditionally, running Ruby code in WebAssembly or Node.js required wrapping Ruby code inside JavaScript template strings or passing code via `vm.eval("...")`. Using `rspec-wasm` provides key benefits:

- **IDE Support**: Full syntax highlighting, formatting, static analysis, and autocompletion for Ruby files.
- **Native RSpec**: Write pure Ruby test suites (`*_spec.rb`) without any JavaScript boilerplate.
- **Flexible Ruby WASM**: Use the bundled Ruby 4.1 runtime, a [different Ruby version](#using-a-different-ruby-version), or a [compatible custom build](#using-a-custom-ruby-wasm).

`rspec-wasm` solves this by seamlessly hooking Ruby's `Kernel#require`, `require_relative`, and `load` methods to resolve `.rb` files directly from your Node.js filesystem.

---

## Limitations

- **Native C-extension Gems**: Host-native extensions cannot be loaded into WASM. A custom build may include extensions compiled for that WASM runtime.
- **Bundler**: Additional pure Ruby gems must be installed into the project-local `vendor/bundle` directory as described below. Gems installed only in the system location are not resolved.
- **Failure Source Snippets**: RSpec may be unable to display the failing source line because Ruby WASM cannot directly read files from the host filesystem. Assertion details and backtraces are still shown.
- **VM-side `require_relative` and Symlinks**: If a VM-side path resolves through a symlink to a path already cached by a host `require`, the collision check may be bypassed and the host implementation may be reused.
- **Host-side `require_relative` and Cached Names**: A previous host `require` may cache a request name that resolves to a different file from a later `require_relative` target. The later call may incorrectly report that the target is already loaded, even if it is missing or different.

---

## Installation

> **Prerequisite:** Node.js 18 or later is required.

Install as a development dependency:

```bash
npm install --save-dev rspec-wasm
```

---

## Quick Start

### 1. Add Test Script to `package.json`

```json
{
  "scripts": {
    "test": "rspec-wasm"
  }
}
```

### 2. Run Tests

Run all specs automatically:

```bash
npx rspec-wasm
# or
npm test
```

Run a specific spec file:

```bash
npx rspec-wasm spec/calculator_spec.rb
```

By default, spec files and Ruby modules can only be loaded from the project workspace and the `rspec-wasm` package. To allow trusted specs to load files outside these roots, opt in explicitly:

```bash
npx rspec-wasm --allow-outside-roots spec/calculator_spec.rb
```

This option allows Ruby files anywhere on the host filesystem to be loaded and evaluated. Use it only with trusted specs and dependencies.

### JavaScript Setup and Teardown

To initialize a JavaScript runtime before RSpec loads the spec files, create `rspec-wasm.config.mjs` in the workspace root:

```js
export default {
  async setup({ vm, workspaceRoot }) {
    const runtime = await initializeRuntime(workspaceRoot);
    connectRuntime(vm, runtime);
  },

  async teardown({ vm, workspaceRoot }) {
    await disposeRuntime(vm, workspaceRoot);
  },
};
```

The execution order is:

```text
Create Ruby VM and register require hook
  -> await setup({ vm, workspaceRoot })
  -> load and run RSpec specs
  -> await teardown({ vm, workspaceRoot })
```

Both hooks receive the same Ruby VM used by RSpec. `workspaceRoot` is the absolute working directory from which `rspec-wasm` was started. `teardown` runs after a passing or failing RSpec run, and also when `setup` throws. If `setup` fails, specs are not started and the command exits with a non-zero status.

JavaScript functions exposed through `globalThis` can be called from Ruby specs. Promise-returning functions can be awaited because RSpec runs through RubyVM's asynchronous evaluation API:

```ruby
require "js"

RSpec.describe "JavaScript runtime" do
  it "awaits asynchronous work" do
    result = JS.global[:runtime].call(:calculate, 21).await
    expect(result.to_i).to eq(42)
  end
end
```

By default, `rspec-wasm.config.mjs` is preferred over `rspec-wasm.config.js`. ES Modules with a default export are recommended. A `.js` file follows the Node.js module type of its project and may use `module.exports` in a CommonJS project. To select another file, pass a path relative to the workspace root (or an absolute path):

```bash
npx rspec-wasm --config config/rspec-wasm.mjs spec/example_spec.rb
```

Configuration files execute arbitrary JavaScript in the Node.js process. Only use trusted configuration and dependencies.

### Using a Different Ruby Version

The bundled Ruby 4.1 WASM is used by default. To use another version, add the corresponding official npm package and set `wasmPath` to its WASM binary. For example, for Ruby 3.4:

```bash
npm install --save-dev --save-exact @ruby/3.4-wasm-wasi@2.11.1
```

In the workspace's `rspec-wasm.config.mjs`:

```js
export default {
  wasmPath: "./node_modules/@ruby/3.4-wasm-wasi/dist/ruby+stdlib.wasm",
};
```

Run `npx rspec-wasm` as usual. For Ruby 3.3 or 4.0, replace `3.4` with `3.3` or `4.0` in both the package name and path.

With the official versioned packages and `@ruby/wasm-wasi` both at 2.11.1, basic RSpec, `require_relative`, mocks, and JavaScript Promise execution were verified on Ruby 3.3.14, 3.4.13, 4.0.10, and 4.1.0. Ruby 3.2 is not provided by ruby.wasm 2.11.x, and with 2.10.1 Ruby 3.2.4 failed to run specs with a `SystemStackError`. Compatibility with all features or other versions is not guaranteed.

### Using a Custom Ruby WASM

Set `wasmPath` in `rspec-wasm.config.mjs` to use a custom Ruby WASM, for example one created with `rbwasm pack`:

```js
export default {
  wasmPath: "./build/ruby.wasm",
  async setup({ vm }) {
    // Load any initialization required by the custom environment.
    vm.eval('require "rubygems"');
  },
};
```

The path is absolute or relative to the workspace root (the working directory), even when `--config` selects a configuration file in another directory. Omit `wasmPath` to keep using the bundled Ruby 4.1 WASM. A missing or invalid custom WASM fails the run; it does not fall back to the bundled runtime.

The custom module must be compatible with the installed `@ruby/wasm-wasi` `DefaultRubyVM`, including its WASI/JS imports and Ruby VM interface. It must provide `js`, `json`, `stringio`, and the standard libraries required by RSpec and the application. This does not guarantee compatibility with every `rbwasm pack` output or Ruby version. Use only trusted WASM and configuration.

For example, with an RgGen WASM containing `rggen-core`, a workspace spec can exercise the embedded gem:

```ruby
require "rggen/core"

RSpec.describe "embedded RgGen" do
  it "creates a builder" do
    expect(RgGen::Core::Builder.create).to be_a(RgGen::Core::Builder::Builder)
  end
end
```

Save it as `spec/rggen_spec.rb` and run `npx rspec-wasm`. Use `setup` to load any RubyGems or application initialization the custom build requires.

#### Loading Ruby Files

When `wasmPath` is set, a normal `require` searches for files in this order:

1. Libraries and embedded gems inside the Ruby VM
2. Files in the workspace
3. RSpec bundled with `rspec-wasm`
4. Gems installed in the workspace's `vendor/bundle`

For example, if `require "rggen/core"` is available both inside the VM and in `vendor/bundle`, the VM's file is used. If a dependency error occurs while loading that file, the error is reported rather than retrying with the host file of the same name.

**Choosing RSpec:** If the WASM contains `rspec/core`, its RSpec is used; otherwise, RSpec is loaded from the host. If a required RSpec component is missing from the selected side, loading fails instead of borrowing it from the other side. This selection also applies to absolute paths under identified RSpec component directories. If RSpec was loaded before the require hook was installed, that existing state remains.

**`require_relative`:** The path is resolved relative to the calling file, on the same filesystem. For example, `require_relative "../lib/calculator"` in the workspace's `spec/calculator_spec.rb` loads the workspace's `lib/calculator.rb`. A call from a file inside the VM instead searches inside the VM. Neither falls back to the other filesystem if the file is missing, subject to the caching limitations described above.

The host file access restrictions described above still apply. If the calling file has the same absolute path on both the host and the VM and its origin cannot be determined, a `LoadError` is raised. A `LoadError` is also raised if a VM-side `require_relative` targets a path already cached by a host `require`, except for the symlink limitation described above. The priority for `load` remains unchanged.

This mechanism is not a Bundler dependency solver and does not automatically verify gem versions or compatibility. Use compatible versions of RSpec and its dependencies.

### Using Additional Gems with Bundler

Add pure Ruby gems to your `Gemfile`, then install them into the project-local Bundler path:

```bash
bundle config set --local path vendor/bundle
bundle config set --local force_ruby_platform true
bundle install
bundle clean
```

Notes:
* `rspec-wasm` resolves additional gem libraries from `vendor/bundle/ruby/*/gems/*/lib`. With the default runtime, bundled RSpec takes precedence over those gems; custom WASM resolution is described above.
* Ruby and Bundler are only required to install or update additional gems.
* Commit `Gemfile` and `Gemfile.lock`. Whether to commit `vendor/bundle` depends on your project's deployment policy.

---

## Project Structure & Example

Standard project layout:

```text
.
├── package.json
├── lib/
│   └── calculator.rb
└── spec/
    └── calculator_spec.rb
```

### `lib/calculator.rb`

```ruby
class Calculator
  def self.add(a, b)
    a + b
  end
end
```

### `spec/calculator_spec.rb`

```ruby
require "calculator"

RSpec.describe Calculator do
  describe ".add" do
    it "adds two numbers correctly" do
      expect(Calculator.add(1, 2)).to eq(3)
    end

    it "adds negative numbers correctly" do
      expect(Calculator.add(-1, 5)).to eq(4)
    end
  end
end
```

Running `npx rspec-wasm` outputs:

```text
Calculator
  .add
    adds two numbers correctly
    adds negative numbers correctly

Finished in 0.02 seconds (files took 0.70 seconds to load)
2 examples, 0 failures
```

---

## Tip for AI-Driven Development

If you use AI coding assistants like **Cursor**, **GitHub Copilot**, or **Google Antigravity**, you can provide the following system prompt to generate pure Ruby specs compatible with `rspec-wasm`:

> **Prompt Example for AI Assistants:**  
> *"Please generate a pure Ruby implementation in `lib/` and corresponding RSpec unit tests in `spec/*_spec.rb`. Do not embed Ruby inside JavaScript string literals or write JS test runners. All specs will be executed directly via `npx rspec-wasm`."*

---

## Local Development

To contribute or run `rspec-wasm` locally:

### 1. Clone & Install

```bash
git clone https://github.com/dogrun-inc/rspec-wasm.git
cd rspec-wasm
npm install
```

### 2. Prepare Bundled RSpec Gems

The repository already includes the RSpec sources under `vendor/gems`, so no Ruby installation is needed for normal development. To recreate or update the bundle, install Ruby and run these commands from the repository root after clearing `vendor/gems`:

```bash
gem unpack rspec --version 3.13.2 --target vendor/gems
gem unpack rspec-core --version 3.13.6 --target vendor/gems
gem unpack rspec-expectations --version 3.13.5 --target vendor/gems
gem unpack rspec-mocks --version 3.13.8 --target vendor/gems
gem unpack rspec-support --version 3.13.7 --target vendor/gems
npm run verify:bundled-gems
```

Commit the updated Gem sources and license files together. Do not use unpinned versions, because the directory names are part of the verified package layout.

### 3. Link CLI Globally

```bash
npm link
```

### 4. Run Tests

```bash
npm test
# or run globally linked binary
rspec-wasm
```

---

## License

This project is licensed under the [MIT License](LICENSE).
