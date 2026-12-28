import { describe, expect, it } from "vitest";
import { flaskAppSpec } from "./flaskApp";

const flask = "from flask import Flask\n";

describe("flaskAppSpec", () => {
  it("finds a module-level Flask app in the candidate files", () => {
    expect(flaskAppSpec({ "app.py": `${flask}\napp = Flask(__name__)\n` })).toBe("app:app");
    expect(flaskAppSpec({ "wsgi.py": "import flask\n\napplication = flask.Flask(__name__)\n" })).toBe(
      "wsgi:application",
    );
    expect(flaskAppSpec({ "app/main.py": `${flask}app = Flask(__name__)\n` })).toBe("app.main:app");
    expect(flaskAppSpec({ "src/app.py": `${flask}app = Flask(__name__)\n` })).toBe("src.app:app");
    expect(flaskAppSpec({ "src/app/main.py": `${flask}app = Flask(__name__)\n` })).toBe("src.app.main:app");
    expect(flaskAppSpec({ "app.py": `${flask}\napplication: Flask = Flask(__name__)\n` })).toBe("app:application");
  });

  it("finds factories returning Flask apps, directly or through a variable", () => {
    expect(flaskAppSpec({ "app.py": `${flask}\ndef create_app():\n    return Flask(__name__)\n` })).toBe(
      "app:create_app()",
    );
    expect(flaskAppSpec({ "app.py": `${flask}def create_app(): return Flask(__name__)\n` })).toBe("app:create_app()");
    const factory = [
      flask,
      "def make_app(config=None):",
      "    application = Flask(__name__)",
      "    application.config.from_object(config)",
      "    return application",
      "",
    ].join("\n");
    expect(flaskAppSpec({ "src/main.py": factory })).toBe("src.main:make_app()");
    const routed = [
      flask,
      "def create_app():",
      "    app = Flask(__name__)",
      "    @app.route('/')",
      "    def index():",
      "        return 'hi'",
      "    return app",
      "",
    ].join("\n");
    expect(flaskAppSpec({ "app.py": routed })).toBe("app:create_app()");
  });

  it("ignores methods, async factories, nested functions and other returns", () => {
    expect(flaskAppSpec({ "app.py": "import flask\nFlaskApp = 1\n" })).toBeNull();
    expect(flaskAppSpec({ "app.py": `${flask}\ndef helper():\n    return Flask(__name__)\n` })).toBeNull();
    expect(
      flaskAppSpec({ "app.py": "class App:\n    def create_app(self):\n        return Flask(__name__)\n" }),
    ).toBeNull();
    expect(flaskAppSpec({ "app.py": `${flask}\nasync def create_app():\n    return Flask(__name__)\n` })).toBeNull();
    expect(
      flaskAppSpec({ "app.py": `${flask}\ndef create_app():\n    app = Flask(__name__)\n    return None\n` }),
    ).toBeNull();
    const branch = [
      flask,
      "def create_app(debug=False):",
      "    app = Flask(__name__)",
      "    if debug:",
      "        return",
      "    return app",
      "",
    ].join("\n");
    expect(flaskAppSpec({ "app.py": branch })).toBeNull();
    expect(flaskAppSpec({ "app.py": `${flask}\ndef main():\n    app = Flask(__name__)\n    return app\n` })).toBeNull();
    expect(flaskAppSpec({ "app.py": `${flask}\nif True:\n    app = Flask(__name__)\n` })).toBeNull();
  });

  it("ignores Flask mentions in comments and strings", () => {
    expect(flaskAppSpec({ "app.py": "# app = Flask(__name__)\n" })).toBeNull();
    expect(flaskAppSpec({ "app.py": "note = 'app = Flask(__name__)'\n" })).toBeNull();
    expect(flaskAppSpec({ "app.py": '"""\napp = Flask(__name__)\n"""\n' })).toBeNull();
    expect(flaskAppSpec({ "app.py": `${flask}# def create_app():\n#     return Flask(__name__)\n` })).toBeNull();
    expect(
      flaskAppSpec({ "app.py": `${flask}doc = """\ndef create_app():\n    return Flask(__name__)\n"""\n` }),
    ).toBeNull();
    expect(flaskAppSpec({ "app.py": flask })).toBeNull();
  });

  it("prefers a module-level assignment over a factory, in any candidate file", () => {
    const both = `${flask}\napp = Flask(__name__)\n\ndef create_app():\n    app = Flask(__name__)\n    return app\n`;
    expect(flaskAppSpec({ "app.py": both })).toBe("app:app");
    const factory = `${flask}\ndef create_app():\n    return Flask(__name__)\n`;
    expect(flaskAppSpec({ "app.py": factory, "main.py": `${flask}\napp = Flask(__name__)\n` })).toBe("main:app");
    expect(flaskAppSpec({ "app.py": factory, "src/wsgi.py": "import flask\n\napp = flask.Flask(__name__)\n" })).toBe(
      "src.wsgi:app",
    );
  });

  it("takes the candidates in detector order when several match", () => {
    const app = `${flask}app = Flask(__name__)\n`;
    expect(flaskAppSpec({ "app.py": app, "wsgi.py": app })).toBe("app:app");
    expect(flaskAppSpec({ "wsgi.py": app, "main.py": app })).toBe("wsgi:app");
    const factory = `${flask}\ndef create_app():\n    return Flask(__name__)\n`;
    expect(flaskAppSpec({ "app.py": factory, "src/app.py": app })).toBe("src.app:app");
  });

  it("finds nothing without a Flask app", () => {
    expect(flaskAppSpec({})).toBeNull();
    expect(flaskAppSpec({ "app.py": "print('hi')\n", "main.py": "" })).toBeNull();
  });
});
