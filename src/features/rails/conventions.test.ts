import { describe, expect, it } from "vitest";
import { actionAt, controllerName, plurals, railsFile, railsTargets, type RailsFs } from "./conventions";

const CONTROLLER = `class Admin::UsersController < ApplicationController
  before_action :load_user

  def index
    @users = User.all
  end

  def show
  end
end
`;

const files: Record<string, string[]> = {
  "/app/app/views/admin/users": ["index.html.erb", "show.html.erb", "_form.html.erb"],
  "/app/app/helpers/admin": ["users_helper.rb"],
  "/app/app/models": ["user.rb"],
  "/app/app/controllers/admin": ["users_controller.rb"],
  "/app/app/controllers": ["people_controller.rb", "users_controller.rb"],
  "/app/db/migrate": [
    "20240101000000_create_users.rb",
    "20240102000000_add_email_to_users.rb",
    "20240103_create_posts.rb",
  ],
};
const texts: Record<string, string> = {
  "/app/app/controllers/admin/users_controller.rb": CONTROLLER,
  "/app/app/controllers/users_controller.rb": "class UsersController\nend\n",
};
const fs: RailsFs = { list: async (d) => files[d] ?? null, read: async (p) => texts[p] ?? null };

describe("rails conventions", () => {
  it("names a controller", () => {
    expect(controllerName("admin/order_items")).toBe("Admin::OrderItemsController");
  });

  it.each([
    ["user", "users"],
    ["category", "categories"],
    ["day", "days"],
    ["box", "boxes"],
    ["address", "addresses"],
    ["movie", "movies"],
    ["cache", "caches"],
    ["status", "statuses"],
    ["alias", "aliases"],
    ["bus", "buses"],
    ["analysis", "analyses"],
    ["quiz", "quizzes"],
    ["index", "indices"],
    ["medium", "media"],
    ["wife", "wives"],
    ["shelf", "shelves"],
    ["wave", "waves"],
    ["mouse", "mice"],
    ["house", "houses"],
    ["person", "people"],
    ["sales_person", "sales_people"],
    ["woman", "women"],
    ["node_child", "node_children"],
    ["news", "news"],
    ["time_series", "time_series"],
    ["equipment", "equipment"],
    ["price", "prices"],
  ])("pluralizes %s as Rails does", (singular, plural) => {
    expect(plurals(singular)[0]).toBe(plural);
  });

  it("classifies files under app/", () => {
    expect(railsFile("/app/app/controllers/admin/users_controller.rb")).toEqual({
      kind: "controller",
      root: "/app",
      resource: "admin/users",
    });
    expect(railsFile("/app/app/views/users/index.html.erb")).toMatchObject({ kind: "view", file: "index.html.erb" });
    expect(railsFile("/app/app/views/layouts/application.html.erb")).toBeNull();
    expect(railsFile("/app/app/controllers/application_controller.rb")).toBeNull();
    expect(railsFile("/app/app/models/concerns/taggable.rb")).toBeNull();
    expect(railsFile("/app/lib/tasks/x.rb")).toBeNull();
  });

  it("finds the action at the caret", () => {
    expect(actionAt(CONTROLLER, CONTROLLER.indexOf("User.all"))).toBe("index");
    expect(actionAt(CONTROLLER, CONTROLLER.indexOf("before_action"))).toBeNull();
  });

  it("goes from an action to its views, and from a controller to all of them, its helper and model", async () => {
    const at = CONTROLLER.indexOf("User.all");
    const path = "/app/app/controllers/admin/users_controller.rb";
    expect(await railsTargets(path, CONTROLLER, at, fs)).toEqual([
      { path: "/app/app/views/admin/users/index.html.erb", group: "view" },
      { path: "/app/app/helpers/admin/users_helper.rb", group: "helper", label: undefined },
      { path: "/app/app/models/user.rb", group: "model", label: undefined },
    ]);
    const all = await railsTargets(path, CONTROLLER, 0, fs);
    expect(all.filter((t) => t.group === "view").map((t) => t.path.split("/").pop())).toEqual([
      "_form.html.erb",
      "index.html.erb",
      "show.html.erb",
    ]);
  });

  it("goes from a view to its action", async () => {
    const [target] = await railsTargets("/app/app/views/admin/users/show.html.erb", "", 0, fs);
    expect(target).toEqual({
      path: "/app/app/controllers/admin/users_controller.rb",
      group: "controller",
      line: 7,
      label: "Admin::UsersController#show",
    });
    const [partial] = await railsTargets("/app/app/views/admin/users/_form.html.erb", "", 0, fs);
    expect(partial).toMatchObject({ line: undefined, label: "Admin::UsersController" });
  });

  it("goes from a model to its controller and migrations", async () => {
    const targets = await railsTargets("/app/app/models/user.rb", "", 0, fs);
    expect(targets.map((t) => [t.group, t.path.split("/").pop()])).toEqual([
      ["controller", "users_controller.rb"],
      ["migration", "20240101000000_create_users.rb"],
      ["migration", "20240102000000_add_email_to_users.rb"],
    ]);
  });

  it.each([
    ["movies", "movie"],
    ["cookies", "cookie"],
    ["caches", "cache"],
    ["statuses", "status"],
    ["analyses", "analysis"],
    ["quizzes", "quiz"],
    ["news", "news"],
    ["series", "series"],
    ["sales_people", "sales_person"],
    ["profile", "profile"],
    ["humans", "human"],
    ["indexes", "index"],
    ["indices", "index"],
  ])("goes from the %s controller to the %s model and back", async (resource, model) => {
    const controller = `/app/app/controllers/${resource}_controller.rb`;
    const modelPath = `/app/app/models/${model}.rb`;
    const dirs: Record<string, string[]> = {
      "/app/app/models": ["application_record.rb", "concerns", `${model}.rb`, `${model}_item.rb`],
    };
    const app: RailsFs = {
      list: async (d) => dirs[d] ?? null,
      read: async (p) => (p === controller ? "class C\nend\n" : null),
    };
    expect(await railsTargets(controller, "", 0, app)).toEqual([{ path: modelPath, group: "model" }]);
    // A singular controller (`resource :profile, controller: "profile"`) isn't derived from the model.
    const back = await railsTargets(modelPath, "", 0, app);
    expect(back.map((t) => t.path)).toEqual(resource === "profile" ? [] : [controller]);
  });

  it("finds the migrations of either plural of a model", async () => {
    const names = ["1_create_indices.rb", "2_add_a_to_indexes.rb", "3_create_index.rb", "4_create_indexes_old.rb"];
    const list = async (d: string) => (d === "/app/db/migrate" ? names : null);
    const targets = await railsTargets("/app/app/models/index.rb", "", 0, { list, read: async () => null });
    expect(targets.map((t) => t.path.split("/").pop())).toEqual(names.slice(0, 2));
  });

  it("offers every model a controller's name can come from, and none without app/models", async () => {
    const list = async (d: string) => (d === "/app/app/models" ? ["base.rb", "basis.rb", "bases.txt"] : null);
    const path = "/app/app/controllers/bases_controller.rb";
    const targets = await railsTargets(path, "", 0, { list, read: async () => null });
    expect(targets.map((t) => t.path)).toEqual(["/app/app/models/base.rb", "/app/app/models/basis.rb"]);
    expect(await railsTargets(path, "", 0, { list: async () => null, read: async () => null })).toEqual([]);
  });

  describe("in a namespace", () => {
    const app = (...paths: string[]): RailsFs => ({
      list: async (dir) => {
        const names = paths.filter((p) => p.slice(0, p.lastIndexOf("/")) === dir).map((p) => p.slice(dir.length + 1));
        return names.length ? names : null;
      },
      read: async (path) => (paths.includes(path) ? "" : null),
    });
    const targets = async (path: string, ...paths: string[]) =>
      (await railsTargets(`/app/${path}`, "", 0, app(...paths.map((p) => `/app/${p}`)))).map((t) =>
        t.path.slice("/app/".length),
      );

    it("goes from a controller to the models of its namespace and the ones around it, the closest first", async () => {
      const path = "app/controllers/shop/admin/users_controller.rb";
      const own = "app/models/shop/admin/user.rb";
      const outer = "app/models/shop/user.rb";
      const top = "app/models/user.rb";
      expect(await targets(path, top, outer, own)).toEqual([own, outer, top]);
      expect(await targets(path, own)).toEqual([own]);
      expect(await targets(path, top)).toEqual([top]);
      expect(await targets(path, "app/models/admin/user.rb", "app/models/shop/admin/post.rb")).toEqual([]);
      expect(await targets("app/controllers/users_controller.rb", outer)).toEqual([]);
    });

    it("goes from a model to the controllers of its namespace and the ones around it, the closest first", async () => {
      const path = "app/models/shop/admin/user.rb";
      const own = "app/controllers/shop/admin/users_controller.rb";
      const outer = "app/controllers/shop/users_controller.rb";
      const top = "app/controllers/users_controller.rb";
      expect(await targets(path, top, outer, own)).toEqual([own, outer, top]);
      expect(await targets(path, top)).toEqual([top]);
      expect(await targets(path, "app/controllers/admin/users_controller.rb")).toEqual([]);
    });

    it("goes from a model to the migrations of its table with and without the modules' prefix", async () => {
      const path = "app/models/shop/admin/user.rb";
      const own = ["db/migrate/1_create_shop_admin_users.rb", "db/migrate/2_add_a_to_shop_admin_users.rb"];
      const outer = "db/migrate/3_create_shop_users.rb";
      const top = "db/migrate/4_create_users.rb";
      expect(await targets(path, top, outer, ...own)).toEqual([...own, outer, top]);
      expect(await targets(path, "db/migrate/5_create_admin_users.rb")).toEqual([]);
      expect(await targets(path, top)).toEqual([top]);
      expect(await targets("app/models/user.rb", outer, ...own)).toEqual([]);
    });
  });
});
