require "js"
require "json"

# Track loaded feature paths to prevent redundant loading or infinite recursion loops
$LOADED_FEATURES_SET ||= {}

# = CustomRequireHook
#
# +CustomRequireHook+ intercepts Ruby's core file-loading mechanisms (+require+, +require_relative+, +load+)
# inside the +ruby.wasm+ Virtual Machine environment.
#
# When Ruby code inside WASM executes +require+ or +load+, this module intercepts the call and
# delegates file lookup to Node.js filesystem via JS interop (+JS.global.call(:resolveRubyModule, ...)+).
# Found files are evaluated directly in +TOPLEVEL_BINDING+, and pending +autoload+ triggers are cleared.
#
module CustomRequireHook
  @host_sources = {}

  # Clears any pending +autoload+ constant definitions matching the given feature path.
  #
  # In CRuby, evaluating source code via +eval+ does not automatically clear internal +autoload+
  # constant triggers. This method searches all loaded modules and removes matching +autoload+
  # constants prior to evaluation to avoid +NameError+ or autoload recursion issues.
  #
  # == Parameters:
  # [feature_name]
  #   Feature name or file path string (e.g., +"rspec/core/profiler"+ or +"lib/calculator.rb"+).
  #
  def clear_autoload_for(feature_name)
    target = feature_name.sub(/\.rb$/, "")
    ObjectSpace.each_object(Module) do |mod|
      mod.constants(false).each do |const_name|
        auto_path = mod.autoload?(const_name)
        if auto_path
          auto_clean = auto_path.to_s.sub(/\.rb$/, "")
          if target.end_with?(auto_clean) || auto_clean.end_with?(target)
            begin
              mod.send(:remove_const, const_name)
            rescue NameError
            end
          end
        end
      end
    end
  rescue => e
  end

  # Intercepts +Kernel#load+ calls.
  #
  # Delegates file resolution to Node.js FS via +resolveRubyModule+. If resolved, clears
  # matching autoload triggers and evaluates the source code.
  #
  # == Parameters:
  # [name]
  #   File path or feature name to load.
  # [wrap]
  #   Optional module wrapping flag (passed to super if fallback occurs).
  #
  # == Returns:
  # +true+ if the file was resolved and evaluated from Node.js FS, or fallback result.
  #
  def load(name, wrap = false)
    feature_name = name.to_s
    res = JS.global.call(:resolveRubyModule, feature_name).to_s
    if !res.empty? && res != "null" && res != "undefined"
      data = JSON.parse(res)
      ruby_code = data["code"]
      file_path = data["file_path"]

      clear_autoload_for(feature_name)
      clear_autoload_for(file_path)

      CustomRequireHook.instance_variable_get(:@host_sources)[File.expand_path(file_path)] = true
      eval(ruby_code, TOPLEVEL_BINDING, file_path)
      return true
    end

    super(name, wrap)
  end

  # Intercepts +Kernel#require_relative+ calls.
  #
  # Resolves relative feature paths using the caller's location (+caller_locations+) and delegates
  # execution to +require+.
  #
  # == Parameters:
  # [relative_feature]
  #   Relative feature path string passed to +require_relative+.
  #
  def require_relative(relative_feature)
    loc = caller_locations(1, 1).first
    base_file = loc.absolute_path || loc.path
    if base_file.nil? || base_file.empty?
      raise LoadError, "cannot infer basepath for require_relative"
    end
    caller_dir = File.dirname(base_file)
    abs_feature = File.expand_path(relative_feature.to_s, caller_dir)
    host_sources = CustomRequireHook.instance_variable_get(:@host_sources)
    if host_sources[File.expand_path(base_file)]
      if File.file?(base_file)
        raise LoadError, "ambiguous require_relative source exists in both host and Ruby VM: #{base_file}"
      end
      result = require_host_feature(abs_feature, true)
      return result unless result.nil?
      error = LoadError.new("cannot load such file -- #{abs_feature}")
      error.define_singleton_method(:path) { abs_feature }
      raise error
    end

    candidates = if abs_feature.end_with?(".rb", ".so")
      [abs_feature]
    else
      [abs_feature, "#{abs_feature}.rb", "#{abs_feature}.so"]
    end
    collision = candidates.find do |candidate|
      host_sources[candidate] && $LOADED_FEATURES_SET[candidate] && $LOADED_FEATURES.include?(candidate)
    end
    if collision
      error = LoadError.new("require_relative target conflicts with a loaded host feature: #{collision}")
      error.define_singleton_method(:path) { abs_feature }
      raise error
    end

    # Call the original require with an explicit path: super on require_relative
    # would resolve relative to this hook rather than the original caller.
    CustomRequireHook.instance_method(:require).bind(self).super_method.call(abs_feature)
  end

  # Intercepts +Kernel#require+ calls.
  #
  # Delegates feature lookup to Node.js FS via +resolveRubyModule+.
  # If found, registers the feature in +$LOADED_FEATURES+, clears autoload triggers, and evaluates
  # the code in +TOPLEVEL_BINDING+.
  #
  # == Parameters:
  # [name]
  #   Feature name or path requested (e.g., +"calculator"+, +"rspec/core"+).
  #
  # == Returns:
  # +true+ if newly required, +false+ if already loaded.
  #
  def require(name)
    feature_name = name.to_s
    return false if $LOADED_FEATURES_SET[feature_name]

    prefer_embedded = defined?(RSPEC_WASM_PREFER_EMBEDDED) && RSPEC_WASM_PREFER_EMBEDDED
    rspec_feature = feature_name == "rspec" || feature_name == "rspec.rb" ||
      feature_name.start_with?("rspec/")
    if prefer_embedded && !rspec_feature
      rspec_feature = rspec_source_path?(feature_name, caller_locations(1, 1).first)
    end

    if prefer_embedded && rspec_feature
      unless CustomRequireHook.instance_variable_defined?(:@rspec_source)
        # Select one source for the whole RSpec family before loading any component.
        features_before = $LOADED_FEATURES.dup
        CustomRequireHook.instance_variable_set(:@rspec_source, :embedded)
        begin
          loaded = super("rspec/core")
        rescue LoadError => error
          raise unless error.path == "rspec/core"

          CustomRequireHook.instance_variable_set(:@rspec_source, :host)
        else
          return loaded if feature_name == "rspec/core" || feature_name == "rspec/core.rb"

          expected = feature_name.end_with?(".rb", ".so") ? feature_name : "#{feature_name}.rb"
          return true if ($LOADED_FEATURES - features_before).any? { |path| path == expected || path.end_with?("/#{expected}") }
        end
      end

      if CustomRequireHook.instance_variable_get(:@rspec_source) == :embedded
        return super(name)
      end
    elsif prefer_embedded
      begin
        return super(name)
      rescue LoadError => error
        raise unless error.path == feature_name
      end
    end

    result = require_host_feature(feature_name)
    return result unless result.nil?

    if prefer_embedded && rspec_feature
      error = LoadError.new("RSpec feature not found in the selected host RSpec: #{feature_name}")
      error.define_singleton_method(:path) { feature_name }
      raise error
    end
    super(name)
  end

  private

  def rspec_source_path?(feature_name, caller_location)
    source = CustomRequireHook.instance_variable_get(:@rspec_source)
    return false unless source
    return false unless feature_name.start_with?("/") || feature_name.match?(/\A[A-Za-z]:[\\\/]/)

    host_sources = CustomRequireHook.instance_variable_get(:@host_sources)
    feature_path = File.expand_path(feature_name)
    candidates = $LOADED_FEATURES + [caller_location&.absolute_path || caller_location&.path].compact
    candidates.any? do |loaded|
      loaded_path = File.expand_path(loaded)
      match = loaded_path.match(%r{\A(.*/rspec/)(?:core|support|expectations|mocks|matchers)(?:/|\.rb\z)})
      next false unless match
      loaded_source = host_sources[loaded_path] ? :host : :embedded
      loaded_source == source && feature_path.start_with?(match[1])
    end
  end

  def require_host_feature(feature_name, exact_path = false)
    return false if $LOADED_FEATURES_SET[feature_name]

    res = JS.global.call(:resolveRubyModule, feature_name, exact_path).to_s
    if !res.empty? && res != "null" && res != "undefined"
      data = JSON.parse(res)
      ruby_code = data["code"]
      file_path = data["file_path"]

      return false if $LOADED_FEATURES_SET[file_path]

      $LOADED_FEATURES_SET[feature_name] = true
      $LOADED_FEATURES_SET[file_path] = true
      $LOADED_FEATURES << file_path unless $LOADED_FEATURES.include?(file_path)

      clear_autoload_for(feature_name)
      clear_autoload_for(file_path)

      CustomRequireHook.instance_variable_get(:@host_sources)[File.expand_path(file_path)] = true
      loaded = false
      begin
        eval(ruby_code, TOPLEVEL_BINDING, file_path)
        loaded = true
      ensure
        unless loaded
          $LOADED_FEATURES_SET.delete(feature_name)
          $LOADED_FEATURES_SET.delete(file_path)
          $LOADED_FEATURES.delete(file_path)
        end
      end
      return true
    end
    nil
  end
end

Kernel.prepend(CustomRequireHook)
