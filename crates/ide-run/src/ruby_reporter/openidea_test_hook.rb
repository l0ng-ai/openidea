# Written by OpenIDEA for test runs. Loaded first in every Ruby the run starts
# (RUBYLIB=<this directory>, RUBYOPT=-ropenidea_test_hook).
#
# Registers the test reporter once a test framework is loaded. Minitest 5 would find a plugin on
# its own, Minitest 6 does not load plugins any more, so both are registered the same way. RSpec has
# no plugins that load by themselves.
if ENV["OPENIDEA_TEST_REPORT"]
  module OpenIdeaTestHook
    @minitest = @rspec = false

    def self.register
      register_minitest unless @minitest
      register_rspec unless @rspec
    end

    def self.register_minitest
      return unless defined?(::Minitest) && ::Minitest.respond_to?(:extensions) && defined?(::Minitest::AbstractReporter)

      @minitest = true
      require "openidea/minitest_reporter"
      ::Minitest.extensions << "openidea" unless ::Minitest.extensions.include?("openidea")
    rescue StandardError, LoadError
      nil # reporting must never break a test run
    end

    def self.register_rspec
      # RSpec 3; a Rakefile loads only its Rake task.
      return unless defined?(::RSpec::Core::Reporter) && ::RSpec::Core::Reporter.method_defined?(:register_listener)

      @rspec = true
      require "openidea/rspec_reporter"
      # `require` is the project's again from here: specs stub it, and Sinatra looks up its `caller`.
      Watch.send(:remove_method, :require)
    rescue StandardError, LoadError
      nil
    end

    # `require "minitest/autorun"` loads Minitest through require_relative, so look after every require.
    module Watch
      private

      def require(path)
        result = super
        OpenIdeaTestHook.register
        result
      end
    end
  end

  # Not to Kernel: Zeitwerk and Bootsnap alias its `require`, and the alias would be this one, without a `super`.
  Object.prepend(OpenIdeaTestHook::Watch)
end
