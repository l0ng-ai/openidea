import { describe, expect, it } from "vitest";
import { railsReferenceAt } from "./references";

const at = (text: string, routes = false) => railsReferenceAt(text.replace("|", ""), text.indexOf("|"), routes);

describe("rails references", () => {
  it("reads method symbols in callbacks", () => {
    expect(at("  before_action :load_|user, only: [:show]")).toEqual({
      kind: "method",
      name: "load_user",
      from: 17,
      to: 26,
    });
    expect(at("  before_action :load_user, if: :ad|min?")).toMatchObject({ name: "admin?" });
    expect(at("  skip_before_action :auth|enticate!")).toMatchObject({ name: "authenticate!" });
    expect(at("  helper_method :current|_user")).toMatchObject({ name: "current_user" });
    expect(at("  validate :email_|format")).toMatchObject({ name: "email_format" });
    expect(at("  has_many :po|sts")).toBeNull();
    expect(at("  before_action Foo::Ba|r")).toBeNull();
  });

  it("reads method symbols in the conditions of other calls", () => {
    expect(at("  validates :name, presence: true, if: :ad|min?")).toEqual({
      kind: "method",
      name: "admin?",
      from: 40,
      to: 46,
    });
    expect(at("  validates_length_of :name, unless: :dr|aft?, maximum: 5")).toMatchObject({ name: "draft?" });
    expect(at("  validates :name, :if => :ad|min?")).toMatchObject({ name: "admin?" });
    expect(at("  validates :name, if: [:admin?, :act|ive?]")).toMatchObject({ name: "active?" });
    expect(at("  validates :name, presence: { if: :ad|min? }")).toMatchObject({ name: "admin?" });
  });

  it("reads conditions on the continuation lines of a call", () => {
    expect(at("  validates :name,\n            presence: true,\n            if: :ad|min?")).toMatchObject({
      name: "admin?",
    });
    expect(at("  before_action :load_user,\n                unless: :gu|est?")).toMatchObject({ name: "guest?" });
  });

  it("leaves symbols that are not conditions alone", () => {
    expect(at("  validates :na|me, if: :admin?")).toBeNull();
    expect(at("  validates :name, if: :admin?, on: :cre|ate")).toBeNull();
    expect(at("  validates :name, if: :admin?, :o|n => :create")).toBeNull();
    expect(at("  validates :name, :i|f => :admin?")).toBeNull();
    expect(at("  validates :name, only_if: :ad|min?")).toBeNull();
    expect(at("  validates :name, if: -> { role == :ad|min }")).toBeNull();
    expect(at("  return :ad|min if admin?")).toBeNull();
    expect(at("  validates :name, if: Foo::Ba|r")).toBeNull();
  });

  it("reads controller actions in routes", () => {
    expect(at('  get "login", to: "sess|ions#new"', true)).toMatchObject({ resources: ["sessions"], action: "new" });
    expect(at("  get '/x' => 'admin/rep|orts#index'", true)).toMatchObject({
      resources: ["admin/reports"],
      action: "index",
    });
    expect(at("  resources :pho|tos", true)).toMatchObject({ resources: ["photos"], action: null });
    expect(at("  resources :users, :pos|ts", true)).toMatchObject({ resources: ["posts"] });
    expect(at("  resource :prof|ile", true)).toMatchObject({ resources: ["profiles"] });
    expect(at("  resource :hum|an", true)).toMatchObject({ resources: ["humen", "humans"] });
    expect(at("  root 'pages#ho|me'", true)).toMatchObject({ resources: ["pages"], action: "home" });
    expect(at("  mount Sidekiq::W|eb", true)).toBeNull();
  });
});
