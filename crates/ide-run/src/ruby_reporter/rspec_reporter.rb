# Written by OpenIDEA for test runs; registered by `openidea_test_hook.rb` once RSpec is loaded.
# Nothing in the project is changed, and the run's own formatters print as they do without it.
#
# One record per line on stdout, which the IDE strips from the console again (`p`: the descriptions of
# the groups, then the example's):
#   @@OPENIDEA@@{"t":"group","p":["User"],"f":"/abs/user_spec.rb","l":1}
#   @@OPENIDEA@@{"t":"start","p":["User","is valid"],"f":"/abs/user_spec.rb","l":2}
#   @@OPENIDEA@@{"t":"printed"}                          what the example prints comes before this
#   @@OPENIDEA@@{"t":"result","p":["User","is valid"],"s":"passed","d":0.001,"f":...,"l":...,"m":"failure text"}
#   @@OPENIDEA@@{"t":"summary","runs":7,"failures":1,"errors":1,"skips":1,"d":0.4}
# A result has `from`, the path it started at, when RSpec named the example only after running it (`it { … }`).
module OpenIdeaRSpec
  # Reports the outermost run only: not the runs a spec starts to test an RSpec extension. (Wrapping
  # `report` would put this file in the backtrace of every failure.)
  module Reports
    def start(*args)
      if (listener = OpenIdeaRSpec.listener)
        OpenIdeaRSpec.running = self
        OpenIdeaRSpec.leave_children_alone
        register_listener(listener, *Listener::EVENTS)
      end
      super
    end

    def finish(*args)
      super
    ensure
      OpenIdeaRSpec.running = nil if OpenIdeaRSpec.running.equal?(self)
    end

    # A spec file that does not load, or a suite or `after(:context)` hook that fails.
    def notify_non_example_exception(exception, context)
      OpenIdeaRSpec.listener(equal?(OpenIdeaRSpec.running))&.error(exception, context)
      super
    end
  end

  class << self
    attr_accessor :running

    # nil during a run (unless the running reporter asks), and when RSpec's output is captured: `--bisect`
    # repeats the suite so.
    def listener(own = false)
      return if running && !own
      return if defined?(::StringIO) && ::RSpec.configuration.output_stream.is_a?(::StringIO)

      @listener ||= begin
        # The hook's `require` is no frame of the project's.
        ::RSpec.configuration.backtrace_exclusion_patterns << /openidea_test_hook\.rb/
        Listener.new(STDOUT)
      end
    rescue StandardError
      nil
    end

    # What a spec starts runs as it does without the IDE: an `rspec` prints no records, and a Ruby given its
    # own `RUBYLIB` does not look for the hook there. Bundler gives the environment it started with back to
    # what runs in `with_original_env` and `with_unbundled_env`.
    def leave_children_alone
      dir = File.expand_path("..", __dir__)
      [ENV, (::Bundler::ORIGINAL_ENV if defined?(::Bundler::ORIGINAL_ENV))].compact.each do |env|
        env.delete("OPENIDEA_TEST_REPORT")
        ["", "BUNDLER_ORIG_"].each do |prefix|
          drop(env, "#{prefix}RUBYOPT", " ") { |option| option == "-ropenidea_test_hook" }
          drop(env, "#{prefix}RUBYLIB", File::PATH_SEPARATOR) { |entry| File.expand_path(entry) == dir }
        end
      end
    rescue StandardError
      nil
    end

    private

    def drop(env, variable, separator, &ours)
      entries = env[variable].to_s.split(separator)
      left = entries.reject(&ours)
      return if left == entries

      left.empty? ? env.delete(variable) : env[variable] = left.join(separator)
    end
  end

  class Listener
    MARK = "@@OPENIDEA@@"
    EVENTS = [:example_group_started, :example_started, :example_finished, :example_passed, :example_failed,
              :example_pending, :dump_summary].freeze
    STYLE = /\e\[[\d;]*m/

    # A colorizer that leaves lines as they are.
    module Plain
      def self.wrap(line, _style)
        line
      end
    end

    def initialize(io)
      io.sync = true
      @io = io
      @cwd = Dir.pwd
      @names = {}
      @taken = {}
      @counts = Hash.new(0)
      @started = @running = nil
    end

    def example_group_started(notification)
      group = notification.group
      emit { { t: "group", p: groups(group), **where(group.metadata) } }
    end

    def example_started(notification)
      example = notification.example
      @running = example
      emit { { t: "start", p: @started = path(example), **where(example.metadata) } }
    end

    def example_finished(_notification)
      emit { { t: "printed" } }
    end

    def example_passed(notification)
      result(notification.example, "passed")
    end

    def example_pending(notification)
      result(notification.example, "skipped") { notification.example.execution_result.pending_message.to_s }
    end

    def example_failed(notification)
      result(notification.example, "failed") { failure(notification) }
    end

    def dump_summary(summary)
      ended = @running
      result(ended, "failed") { "The example ended the process (`exit`): RSpec ran nothing after it." } if ended
      emit do
        errors = summary.respond_to?(:errors_outside_of_examples_count) ? summary.errors_outside_of_examples_count : 0
        { t: "summary", runs: summary.example_count + errors, failures: summary.failure_count + (ended ? 1 : 0), errors: errors,
          skips: summary.pending_count, d: summary.duration }
      end
    end

    # An error outside the examples is a failed test of its own, named as RSpec's message is.
    def error(exception, context)
      emit do
        frames = ::RSpec.configuration.backtrace_formatter.format_backtrace(exception.backtrace || [])
        { t: "result", p: [unique([], title(context), exception.object_id)], s: "failed", **place(frames),
          m: ["#{exception.class}:", exception.message, *frames.map { |f| "# #{f}" }].map { |l| utf8(l) }.join("\n") }
      end
    end

    private

    def result(example, status)
      @running = nil
      emit do
        path = path(example)
        renamed = @started == path ? {} : { from: @started }
        { t: "result", p: path, **renamed, s: status, d: example.execution_result.run_time,
          **where(example.metadata), m: block_given? ? yield : "" }
      end
    end

    # The failure as RSpec prints it, without the example's name above it.
    def failure(notification)
      lines = notification.fully_formatted_lines(nil, Plain).drop(2).join("\n").split("\n")
      indent = lines.reject { |l| l.strip.empty? }.map { |l| l[/\A */].size }.min || 0
      lines.map { |l| l[indent..-1] }.join("\n")
    rescue StandardError
      notification.example.execution_result.exception.message
    end

    # RSpec adds a line for each spec file with a name like that of one that is missing.
    def title(context)
      utf8(context.to_s.lines.first.to_s).sub(/ - Did you mean\?\s*\z/, "").strip
    end

    def groups(group)
      group.parent_groups.reverse.inject([]) do |parents, g|
        parents + [unique(parents, name(g.description, g.metadata), g.object_id)]
      end
    end

    def path(example)
      parents = groups(example.example_group)
      parents + [unique(parents, name(example.description, example.metadata), example.object_id)]
    end

    def name(description, metadata)
      text = utf8(description.to_s).gsub(/\s+/, " ").strip
      text.empty? ? "#{metadata[:file_path]}:#{metadata[:line_number]}" : text
    end

    # Examples and groups in one place may have the same description: the second is `works (2)`.
    def unique(parents, name, id)
      @names[[id, name]] ||= begin
        path = parents + [name]
        begin
          n = @counts[path] += 1
          candidate = n == 1 ? name : "#{name} (#{n})"
        end while @taken[parents + [candidate]]
        @taken[parents + [candidate]] = true
        candidate
      end
    end

    def where(metadata)
      file = metadata[:absolute_file_path] || metadata[:file_path]
      file ? { f: utf8(File.expand_path(file, @cwd)), l: metadata[:line_number] } : {}
    end

    # The first frame in the project.
    def place(frames)
      frames.each do |frame|
        file, line = frame.match(/\A(.+?):(\d+)/)&.captures
        file &&= File.expand_path(file, @cwd)
        return { f: utf8(file), l: line.to_i } if file&.start_with?("#{@cwd}/")
      end
      {}
    end

    def utf8(text)
      # The bytes of a C locale's paths and of binary strings are UTF-8 as a rule.
      bytes = [Encoding::BINARY, Encoding::US_ASCII].include?(text.encoding)
      text = bytes ? text.dup.force_encoding("UTF-8") : text.encode("UTF-8", invalid: :replace, undef: :replace)
      text.scrub
    end

    def emit
      record = yield
      # Not before the specs are loaded: they may choose another version of the gem.
      require "json"
      # ASCII only: the console's encoding may be another one.
      record[:m] = utf8(record[:m]).gsub(STYLE, "") if record[:m]
      @io.write("#{MARK}#{JSON.generate(record, ascii_only: true)}\n")
    rescue StandardError, LoadError
      nil # reporting must never fail a test run
    end
  end
end

RSpec::Core::Reporter.prepend(OpenIdeaRSpec::Reports)
