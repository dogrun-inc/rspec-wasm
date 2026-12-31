**RSpec runner for ruby.wasm**

# rspec-wasm

> ruby.wasm 上でネイティブな RSpec テストを直接実行し、JavaScript 内への Ruby 埋め込みを不要にします。

[English](README.md) | [日本語](README-ja.md)

[![Node.js](https://img.shields.io/badge/Node.js-18+-417E38?logo=Node.js&logoColor=white)](https://nodejs.org/ja)
[![Default Ruby 4.1](https://img.shields.io/badge/Ruby-default%204.1-CC342D?logo=ruby&logoColor=white)](https://www.ruby-lang.org/ja/)
[![ruby.wasm 2.x](https://img.shields.io/badge/ruby.wasm-2.x-654FF0?logo=webassembly&logoColor=white)](https://github.com/ruby/ruby.wasm)
[![RSpec 3.13](https://img.shields.io/badge/RSpec-3.13-E9573F)](https://rspec.info/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## なぜ rspec-wasm なのか？

従来、WebAssembly や Node.js 環境で ruby.wasm のコードを実行・テストするためには、Ruby コードを JavaScript のヒアドキュメントやテンプレート文字列として埋め込み、`vm.eval("...")` で渡す必要がありました。 rspec-wasm を使うと、以下のような点が改善されます。

- **IDE 支援**: Ruby ファイルに対するシンタックスハイライト、フォーマット、静的解析、自動補完が効く。
- **いつもの RSpec**: 純粋な Ruby テストスイート (`*_spec.rb`) で完結し、JavaScript の記述不要。
- **柔軟な Ruby WASM**: 同梱の Ruby 4.1 に加え、[別の Ruby バージョン](#別の-ruby-バージョンを使用)や[互換性のあるカスタムビルド](#カスタム-ruby-wasm-の使用)を使用可能。

`rspec-wasm` は、Ruby の `Kernel#require`、`require_relative`、`load` メソッドを透過的にフックし、Node.js のファイルシステムから直接 `.rb` ファイルを解決することでこの問題を解決します。

---

## 制約事項

- **ホストの C 拡張 Gem**: ホスト向けのネイティブ拡張は WASM に読み込めません。カスタムビルドには、その WASM 向けにコンパイルされた拡張を含められる場合があります。
- **Bundler**: 追加する pure Ruby Gem は、後述の手順でプロジェクト内の `vendor/bundle` へインストールしてください。システム領域にのみインストールされた Gem は解決しません。
- **失敗箇所のソース表示**: Ruby WASM からホストファイルシステムを直接読み取れないため、RSpec が失敗したソース行を表示できない場合があります。アサーションの詳細とバックトレースは表示されます。
- **VM 側の `require_relative` とシンボリックリンク**: VM 側のパスがシンボリックリンクを経由して、ホストの `require` で読み込み済みのパスを指す場合、衝突チェックをすり抜け、ホスト側の実装が再利用されることがあります。
- **ホスト側の `require_relative` と要求名のキャッシュ**: 以前のホスト側の `require` が、後の `require_relative` の対象とは異なるファイルに解決される要求名をキャッシュしている場合、対象が存在しない、または異なるファイルであっても、誤って読み込み済みと判定されることがあります。

---

## インストール

> **前提条件:** Node.js 18 以上が必要です。

開発依存関係 (`devDependencies`) としてインストールします：

```bash
npm install --save-dev rspec-wasm
```

---

## クイックスタート

### 1. `package.json` にテストスクリプトを追加

```json
{
  "scripts": {
    "test": "rspec-wasm"
  }
}
```

### 2. テストの実行

すべての spec を自動検出して実行：

```bash
npx rspec-wasm
# または
npm test
```

特定の spec ファイルのみを指定して実行：

```bash
npx rspec-wasm spec/calculator_spec.rb
```

デフォルトでは、spec ファイルと Ruby モジュールの読み込み元をプロジェクトのワークスペースと `rspec-wasm` パッケージ内に制限します。信頼できる spec から制限外のファイルを読み込む場合のみ、明示的に許可してください：

```bash
npx rspec-wasm --allow-outside-roots spec/calculator_spec.rb
```

このオプションを指定すると、ホストファイルシステム上の任意の Ruby ファイルを読み込んで評価できます。信頼できる spec と依存関係にのみ使用してください。

### JavaScript によるセットアップと終了処理

RSpec が spec ファイルを読み込む前に JavaScript ランタイムを初期化するには、ワークスペース直下に `rspec-wasm.config.mjs` を作成します：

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

処理順は次のとおりです：

```text
Ruby VM を生成して require hook を登録
  -> setup({ vm, workspaceRoot }) を await
  -> RSpec の spec を読み込んで実行
  -> teardown({ vm, workspaceRoot }) を await
```

両フックには RSpec が使用するものと同じ Ruby VM が渡されます。`workspaceRoot` は `rspec-wasm` を起動した作業ディレクトリの絶対パスです。`teardown` は RSpec の成功・失敗にかかわらず実行され、`setup` が例外を送出した場合にも実行されます。`setup` が失敗した場合、spec は実行されず、コマンドは非ゼロの終了ステータスで終了します。

`globalThis` に公開した JavaScript 関数は Ruby spec から呼び出せます。RSpec は RubyVM の非同期評価APIで実行されるため、Promiseを返す関数には `await` を使用できます：

```ruby
require "js"

RSpec.describe "JavaScript runtime" do
  it "awaits asynchronous work" do
    result = JS.global[:runtime].call(:calculate, 21).await
    expect(result.to_i).to eq(42)
  end
end
```

既定では `rspec-wasm.config.mjs` が `rspec-wasm.config.js` より優先され、ES Modules の default export を推奨します。`.js` はプロジェクトの Node.js module type に従うため、CommonJS プロジェクトでは `module.exports` も使用できます。別のファイルを使う場合は、ワークスペースからの相対パス（または絶対パス）を指定します：

```bash
npx rspec-wasm --config config/rspec-wasm.mjs spec/example_spec.rb
```

設定ファイルは Node.js プロセス内で任意の JavaScript を実行します。信頼できる設定と依存関係のみを使用してください。

### 別の Ruby バージョンを使用

既定では同梱の Ruby 4.1 WASM を使用します。別のバージョンを使うには、対応する公式 npm パッケージを追加し、その WASM を `wasmPath` に指定します。例えば Ruby 3.4 の場合：

```bash
npm install --save-dev --save-exact @ruby/3.4-wasm-wasi@2.11.1
```

ワークスペースの `rspec-wasm.config.mjs`：

```js
export default {
  wasmPath: "./node_modules/@ruby/3.4-wasm-wasi/dist/ruby+stdlib.wasm",
};
```

通常どおり `npx rspec-wasm` を実行します。Ruby 3.3 や 4.0 の場合は、パッケージ名とパスの `3.4` を `3.3` や `4.0` に変更してください。

公式パッケージ 2.11.1 と `@ruby/wasm-wasi` 2.11.1 の組み合わせで、Ruby 3.3.14、3.4.13、4.0.10 および 4.1.0 の基本的な RSpec、`require_relative`、mock、JavaScript Promise の実行を確認しています。Ruby 3.2 は ruby.wasm 2.11.x では提供されておらず、2.10.1 の Ruby 3.2.4 では `SystemStackError` が発生し、spec を実行できませんでした。すべての機能や他のバージョンの互換性を保証するものではありません。

### カスタム Ruby WASM の使用

`rspec-wasm.config.mjs` の `wasmPath` で、`rbwasm pack` などで作成したカスタム Ruby WASM を指定できます：

```js
export default {
  wasmPath: "./build/ruby.wasm",
  async setup({ vm }) {
    // カスタム環境に必要な初期化を行います。
    vm.eval('require "rubygems"');
  },
};
```

パスは絶対パス、またはワークスペースのルート（起動時の作業ディレクトリ）からの相対パスです。`--config` で別ディレクトリの設定ファイルを指定しても基準は変わりません。`wasmPath` を省略すると従来どおり同梱の Ruby 4.1 WASM を使用します。指定した WASM が見つからない、または無効な場合はエラーとなり、同梱版へ自動的に切り替わることはありません。

カスタム WASM は、インストール済みの `@ruby/wasm-wasi` の `DefaultRubyVM` と互換性があり、WASI/JS の import や Ruby VM インターフェースを満たす必要があります。また、`js`、`json`、`stringio`、RSpec やアプリケーションに必要な標準ライブラリが必要です。すべての `rbwasm pack` 成果物や Ruby バージョンとの互換性を保証するものではありません。信頼できる WASM と設定のみを使用してください。

例えば `rggen-core` が埋め込まれた RgGen の WASM では、ワークスペースの spec から埋め込み Gem をテストできます：

```ruby
require "rggen/core"

RSpec.describe "embedded RgGen" do
  it "creates a builder" do
    expect(RgGen::Core::Builder.create).to be_a(RgGen::Core::Builder::Builder)
  end
end
```

`spec/rggen_spec.rb` として保存し、`npx rspec-wasm` を実行します。RubyGems やアプリケーションの初期化が必要な場合は `setup` で行ってください。

#### Ruby ファイルの読み込み

`wasmPath` を指定した場合、通常の `require` は次の順にファイルを探します：

1. Ruby VM 内のライブラリや埋め込み Gem
2. ワークスペースのファイル
3. `rspec-wasm` に同梱の RSpec
4. ワークスペースの `vendor/bundle` にインストールした Gem

例えば `require "rggen/core"` に対応するファイルが VM 内と `vendor/bundle` の両方にある場合、VM 内のファイルが使われます。VM 内のファイルの読み込み中に依存関係エラーが発生した場合は、そのエラーを報告し、代わりにホスト上の同名ファイルを読み直すことはありません。

**RSpec の選択:** WASM に `rspec/core` が含まれる場合はその RSpec を、含まれない場合はホスト側の RSpec を使います。選択した側に必要な RSpec コンポーネントがない場合、もう一方から補わずにエラーになります。この選択は、識別済みの RSpec コンポーネントのディレクトリ配下を絶対パスで指定した場合にも適用されます。require hook の登録前に RSpec が読み込まれていた場合は、その状態が残ります。

**`require_relative`:** 呼び出し元のファイルを基準に、同じファイルシステム内を探します。例えば、ワークスペースの `spec/calculator_spec.rb` から `require_relative "../lib/calculator"` を呼ぶと、ワークスペースの `lib/calculator.rb` を読み込みます。一方、VM 内のファイルからの `require_relative` は VM 内を探します。前述のキャッシュに関する制約を除き、対象が見つからなくてもホストと VM の間で切り替わることはありません。

ホスト側の読み込みには、前述のファイルアクセス制限が適用されます。また、呼び出し元と同じ絶対パスのファイルがホストと VM の両方にあり、読み込み元を区別できない場合は `LoadError` になります。前述のシンボリックリンクに関する制約を除き、VM 側の `require_relative` の対象と同じパスがホストから `require` で読み込み済みの場合も `LoadError` になります。`load` の優先順位は変わりません。

この仕組みは Bundler の依存関係ソルバーではなく、Gem のバージョンや互換性を自動検証しません。RSpec 一式と依存 Gem は互換性のある組み合わせにしてください。

### Bundler による追加 Gem の導入

アプリケーションで Gem を使用する場合は、`Gemfile` に Gem を追加し、Bundler を使用してプロジェクト内の Bundler パスへインストールします：

```bash
bundle config set --local path vendor/bundle
bundle config set --local force_ruby_platform true
bundle install
bundle clean
```

補足:
* `rspec-wasm` は `vendor/bundle/ruby/*/gems/*/lib` から追加 Gem を解決します。既定のランタイムでは同梱 RSpec がそれらに優先されます。カスタム WASM の解決順は上記を参照してください。
* Ruby と Bundler が必要なのは追加 Gem のインストールまたは更新時だけです。
* Gemfile と Gemfile.lock はコミットしてください。vendor/bundle をコミットするかは、プロジェクトの配布方針に合わせてください。

---

## ディレクトリ構成とコード例

標準的なプロジェクト構成例：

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

`npx rspec-wasm` を実行すると以下の出力が得られます：

```text
Calculator
  .add
    adds two numbers correctly
    adds negative numbers correctly

Finished in 0.02 seconds (files took 0.70 seconds to load)
2 examples, 0 failures
```

---

## AI 開発エージェントとの協調利用ガイド

**Cursor**、**GitHub Copilot**、**Google Antigravity** などの AI コーディングアシスタントを使用している場合、以下のプロンプトを与えることで `rspec-wasm` 互換の純粋な Ruby spec を生成させることができます。

> **AI アシスタント向けプロンプト例:**  
> *"JavaScript の文字列リテラルや JS テストランナーを使わず、`lib/` 配下に純粋な Ruby 実装を、`spec/*_spec.rb` 配下に純粋な RSpec ユニットテストを生成してください。作成したすべての spec は `npx rspec-wasm` 経由で直接実行されます。"*

---

## ローカル開発手順

`rspec-wasm` 自体の開発やローカルでのテスト実行手順：

### 1. クローン & インストール

```bash
git clone https://github.com/dogrun-inc/rspec-wasm.git
cd rspec-wasm
npm install
```

### 2. 同梱する RSpec Gem の準備

リポジトリには RSpec のソースを `vendor/gems` 配下に同梱しているため、通常のローカル開発では Ruby のインストールは不要です。同梱内容を再生成または更新する場合は、Ruby をインストールし、`vendor/gems` を空にしてからリポジトリルートで以下を実行します：

```bash
gem unpack rspec --version 3.13.2 --target vendor/gems
gem unpack rspec-core --version 3.13.6 --target vendor/gems
gem unpack rspec-expectations --version 3.13.5 --target vendor/gems
gem unpack rspec-mocks --version 3.13.8 --target vendor/gems
gem unpack rspec-support --version 3.13.7 --target vendor/gems
npm run verify:bundled-gems
```

更新した Gem のソースとライセンスファイルはまとめてコミットしてください。ディレクトリ名もパッケージ構成の検証対象になるため、バージョンを省略しないでください。

### 3. CLI をグローバルリンク

```bash
npm link
```

### 4. テスト実行

```bash
npm test
# またはグローバルリンクされたバイナリを実行
rspec-wasm
```

---

## ライセンス

本プロジェクトは [MIT License](LICENSE) のもとで公開されています。
