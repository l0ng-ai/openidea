import { describe, expect, it } from "vitest";
import { hostFromConfig, parseProperties, parseYaml, renderRequest } from "../spring/request";
import { parseSource } from "../spring/source";
import {
  jaxrsControllers,
  jaxrsControllersInSources,
  jaxrsRoutes,
  locatorTargetType,
  normalizeJaxrsPath,
  quarkusPathFromConfig,
  type JaxrsSource,
} from "./routes";

function src(path: string, text: string, opts: { module?: string; isTest?: boolean } = {}): JaxrsSource {
  const isTest = opts.isTest ?? path.includes("/src/test/");
  const mainAt = path.lastIndexOf("/src/main/");
  const testAt = path.lastIndexOf("/src/test/");
  const module = opts.module ?? (mainAt >= 0 ? path.slice(0, mainAt) : testAt >= 0 ? path.slice(0, testAt) : "/p");
  const rel = path.startsWith("/p/") ? path.slice(3) : path;
  return { path, rel, module, isTest, text, file: parseSource(text) };
}

describe("JAX-RS path normalization and config helpers", () => {
  it("normalizes simple and nested-brace regex path templates to {name}", () => {
    expect(normalizeJaxrsPath("/users/{id}")).toBe("/users/{id}");
    expect(normalizeJaxrsPath("/users/{id: \\d+}")).toBe("/users/{id}");
    expect(normalizeJaxrsPath("/users/{ id : [0-9]{1,5} }")).toBe("/users/{id}");
    expect(normalizeJaxrsPath("/files/{path: .+}")).toBe("/files/{path}");
    expect(normalizeJaxrsPath("/dates/{year:\\d{4}}-{month:\\d{2}}")).toBe("/dates/{year}-{month}");
    expect(normalizeJaxrsPath("/escaped/{id: [a-z\\}]+}/end")).toBe("/escaped/{id}/end");
    expect(normalizeJaxrsPath("/unclosed/{id")).toBe("/unclosed/{id");
  });

  it("reads Quarkus REST path properties from properties and YAML configs", () => {
    expect(quarkusPathFromConfig([parseProperties("quarkus.rest.path=/api/v1\n")])).toBe("/api/v1");
    expect(quarkusPathFromConfig([parseProperties("quarkus.resteasy.path=rest/\n")])).toBe("/rest");
    expect(quarkusPathFromConfig([parseProperties("quarkus.resteasy-reactive.path=/reactive\n")])).toBe("/reactive");
    expect(quarkusPathFromConfig([parseProperties("quarkus.resteasy-custom.path=/custom\n")])).toBe("/custom");
    expect(quarkusPathFromConfig([parseProperties("quarkus.rest.path=${API_ROOT:/fallback}\n")])).toBe("/fallback");
    expect(quarkusPathFromConfig([parseProperties("quarkus.rest.path=${UNRESOLVED}\n")])).toBeNull();
    expect(quarkusPathFromConfig([parseProperties("quarkus.rest.path=/\n")])).toBe("");
    expect(
      quarkusPathFromConfig([
        parseYaml(`quarkus:
  rest:
    path: /yaml-api
`),
      ]),
    ).toBe("/yaml-api");
    // Base property wins over test-profile-only lines; `%test.*` keys are never treated as base keys.
    expect(quarkusPathFromConfig([parseProperties("%test.quarkus.rest.path=/test-only\n")])).toBeNull();
  });

  it("resolves Quarkus HTTP host, port, root path and HTTPS-only settings in hostFromConfig", () => {
    expect(hostFromConfig([parseProperties("quarkus.http.port=9090\nquarkus.http.root-path=/shop\n")])).toBe(
      "http://localhost:9090/shop",
    );
    expect(
      hostFromConfig([parseProperties("quarkus.http.insecure-requests=disabled\nquarkus.http.ssl-port=8444\n")]),
    ).toBe("https://localhost:8444");
    expect(hostFromConfig([parseProperties("quarkus.http.root-path=/\n")])).toBe("http://localhost:8080");
  });

  it("unwraps Class<T> and generics from sub-resource locator return types", () => {
    expect(locatorTargetType("ItemResource")).toBe("ItemResource");
    expect(locatorTargetType("com.acme.ItemResource")).toBe("com.acme.ItemResource");
    expect(locatorTargetType("ItemResource<Order>")).toBe("ItemResource");
    expect(locatorTargetType("Class<ItemResource>")).toBe("ItemResource");
    expect(locatorTargetType("Class<? extends ItemResource>")).toBe("ItemResource");
    expect(locatorTargetType("Class<out ItemResource>")).toBe("ItemResource");
    expect(locatorTargetType("ItemResource?")).toBe("ItemResource");
    expect(locatorTargetType("Class<?>")).toBeNull();
    expect(locatorTargetType("Response")).toBeNull();
    expect(locatorTargetType("void")).toBeNull();
    expect(locatorTargetType("String")).toBeNull();
  });
});

describe("JAX-RS resource indexing (jakarta.ws.rs and javax.ws.rs)", () => {
  it("indexes jakarta.ws.rs resources with all HTTP verbs, constants, consumes/produces and params", () => {
    const java = `package com.example.users;

import jakarta.ws.rs.*;
import jakarta.ws.rs.core.Context;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.UriInfo;
import static jakarta.ws.rs.core.MediaType.SERVER_SENT_EVENTS;

@Path("/users")
@Produces(MediaType.APPLICATION_JSON)
@Consumes({MediaType.APPLICATION_JSON, MediaType.APPLICATION_XML})
public class UserResource {
    private static final String BY_ID = "/{id: \\\\d+}";

    @GET
    public String list(
        @QueryParam("page") @DefaultValue("0") int page,
        @QueryParam("q") String q,
        @HeaderParam("X-Tenant") String tenant,
        @Context UriInfo uriInfo
    ) { return ""; }

    @GET
    @Path(BY_ID)
    public String one(@PathParam("id") long id) { return ""; }

    @POST
    public String create(CreateUser body) { return ""; }

    @PUT
    @Path("/{id: [0-9]{1,5}}")
    public String replace(@PathParam("id") long id, CreateUser body) { return ""; }

    @PATCH
    @Path("/{id}")
    @Consumes(MediaType.APPLICATION_JSON_PATCH_JSON)
    public String patch(@PathParam("id") long id, PatchUser body) { return ""; }

    @DELETE
    @Path("/{id}")
    public void remove(@PathParam("id") long id) {}

    @HEAD
    @Path("/{id}")
    public void exists(@PathParam("id") long id) {}

    @OPTIONS
    public void options() {}

    @GET
    @Path("/stream")
    @Produces(SERVER_SENT_EVENTS)
    public void stream() {}
}
`;
    const routes = jaxrsRoutes([src("/p/src/main/java/com/example/users/UserResource.java", java)]);
    expect(routes.map((r) => `${r.method} ${r.url} (${r.controller}.${r.methodName})`)).toEqual([
      "GET /users (UserResource.list)",
      "GET /users/{id} (UserResource.one)",
      "POST /users (UserResource.create)",
      "PUT /users/{id} (UserResource.replace)",
      "PATCH /users/{id} (UserResource.patch)",
      "DELETE /users/{id} (UserResource.remove)",
      "HEAD /users/{id} (UserResource.exists)",
      "OPTIONS /users (UserResource.options)",
      "GET /users/stream (UserResource.stream)",
    ]);
    expect(routes.every((r) => r.framework === "JAX-RS")).toBe(true);

    const [ctrl] = jaxrsControllers(java);
    expect(ctrl).toBeDefined();
    const byName = (name: string) => ctrl!.endpoints.find((e) => e.methodName === name)!;
    expect(byName("list")).toMatchObject({
      query: [
        { name: "page", value: "0" },
        { name: "q", value: null },
      ],
      headers: [{ name: "X-Tenant", value: "{{X-Tenant}}" }],
      consumes: "application/json",
      produces: "application/json",
      bodyType: null,
    });
    expect(byName("create")).toMatchObject({
      consumes: "application/json",
      produces: "application/json",
      bodyType: "CreateUser",
    });
    expect(byName("patch")).toMatchObject({
      consumes: "application/json-patch+json",
      produces: "application/json",
      bodyType: "PatchUser",
    });
    expect(byName("stream").produces).toBe("text/event-stream");
    expect(renderRequest(byName("create"), { host: "http://localhost:8080", body: { name: "" } })).toContain(
      "Accept: application/json\nContent-Type: application/json\n\n{\n",
    );
  });

  it("indexes javax.ws.rs resources and fully-qualified annotations without imports", () => {
    const legacy = `package com.legacy;
import javax.ws.rs.GET;
import javax.ws.rs.Path;
import javax.ws.rs.Produces;
import javax.ws.rs.core.MediaType;

@Path("items")
public class ItemResource {
    @GET
    @Path("{code: [A-Z]{2}-[0-9]{3}}")
    @Produces(MediaType.TEXT_PLAIN)
    public String get() { return ""; }
}
`;
    const qualified = `package com.fqn;
@jakarta.ws.rs.Path("/health")
public class HealthResource {
    @jakarta.ws.rs.GET
    public String ping() { return "ok"; }
}
`;
    const routes = jaxrsRoutes([
      src("/p/src/main/java/com/legacy/ItemResource.java", legacy),
      src("/p/src/main/java/com/fqn/HealthResource.java", qualified),
    ]);
    expect(routes.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /items/{code}", "GET /health"]);
  });

  it("supports custom @HttpMethod meta-annotations in Java and Kotlin (same-file and cross-file)", () => {
    const meta = `package com.example.http;
import jakarta.ws.rs.HttpMethod;
import java.lang.annotation.*;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
@HttpMethod("PROPFIND")
public @interface PROPFIND {}
`;
    const legacyPatch = `package com.example.http;
import javax.ws.rs.HttpMethod;

@HttpMethod(HttpMethod.PATCH)
public @interface PATCH {}
`;
    const resource = `package com.example.dav;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.HttpMethod;
import com.example.http.PROPFIND;
import com.example.http.PATCH;

@Path("/files")
public class DavResource {
    @HttpMethod("LOCK")
    @interface LOCK {}

    @PROPFIND
    @Path("/{name}")
    public void propfind() {}

    @PATCH
    @Path("/{name}")
    public void patch() {}

    @LOCK
    @Path("/{name}")
    public void lock() {}
}
`;
    const kt = `package com.example.kt
import jakarta.ws.rs.HttpMethod
import jakarta.ws.rs.Path

@HttpMethod("MKCOL")
annotation class MKCOL

@Path("/kt-files")
class KtDavResource {
    @MKCOL
    @Path("/{dir}")
    fun createDir() {}
}
`;
    const routes = jaxrsRoutes([
      src("/p/src/main/java/com/example/http/PROPFIND.java", meta),
      src("/p/src/main/java/com/example/http/PATCH.java", legacyPatch),
      src("/p/src/main/java/com/example/dav/DavResource.java", resource),
      src("/p/src/main/kotlin/com/example/kt/KtDavResource.kt", kt),
    ]);
    expect(routes.map((r) => `${r.method} ${r.url}`)).toEqual([
      "PROPFIND /files/{name}",
      "PATCH /files/{name}",
      "LOCK /files/{name}",
      "MKCOL /kt-files/{dir}",
    ]);
  });

  it("applies @ApplicationPath and Quarkus path properties per module and isolates tests", () => {
    const appA = `package com.a;
import jakarta.ws.rs.ApplicationPath;
import jakarta.ws.rs.core.Application;

@ApplicationPath("/api/a")
public class AppA extends Application {}
`;
    const testAppA = `package com.a;
import jakarta.ws.rs.ApplicationPath;
import jakarta.ws.rs.core.Application;

@ApplicationPath("/test-only")
public class TestAppA extends Application {}
`;
    const resA = `package com.a;
import jakarta.ws.rs.*;

@Path("/orders")
public class OrderResource {
    @GET
    public String list() { return ""; }
}
`;
    const resB = `package com.b;
import jakarta.ws.rs.*;

@Path("/catalog")
public class CatalogResource {
    @GET
    public String list() { return ""; }
}
`;
    const jerseyApp = `package com.c;
import jakarta.ws.rs.ApplicationPath;
import org.glassfish.jersey.server.ResourceConfig;

@ApplicationPath("v2/")
public class JerseyApp extends ResourceConfig {}
`;
    const resC = `package com.c;
import jakarta.ws.rs.*;

@Path("books")
public class BookResource {
    @GET
    public String list() { return ""; }
}
`;
    const quarkusPaths = new Map([
      ["/p/mod-a", "/ignored-because-application-path-wins"],
      ["/p/mod-b", "/q-api"],
    ]);
    const routes = jaxrsRoutes(
      [
        src("/p/mod-a/src/test/java/com/a/TestAppA.java", testAppA),
        src("/p/mod-a/src/main/java/com/a/AppA.java", appA),
        src("/p/mod-a/src/main/java/com/a/OrderResource.java", resA),
        src("/p/mod-b/src/main/java/com/b/CatalogResource.java", resB),
        src("/p/mod-c/src/main/java/com/c/JerseyApp.java", jerseyApp),
        src("/p/mod-c/src/main/java/com/c/BookResource.java", resC),
      ],
      { quarkusPaths },
    );
    expect(routes.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /api/a/orders",
      "GET /q-api/catalog",
      "GET /v2/books",
    ]);
  });

  it("follows sub-resource locators across classes, Class<T>, Kotlin, nesting, multi-mount and cycles", () => {
    const app = `package com.shop;
import jakarta.ws.rs.ApplicationPath;
import jakarta.ws.rs.core.Application;
@ApplicationPath("/api")
public class ShopApp extends Application {}
`;
    const orders = `package com.shop;
import jakarta.ws.rs.*;
import com.shop.sub.ItemResource;

@Path("/orders")
public class OrderResource {
    @Path("/{orderId}/items")
    public ItemResource items(@PathParam("orderId") String orderId) {
        return new ItemResource();
    }

    @Path("/{orderId}/audit")
    public Class<AuditResource> audit() {
        return AuditResource.class;
    }

    @Path("/{orderId}/notes")
    public NoteResource notes() { return new NoteResource(); }
}
`;
    const users = `package com.shop;
import jakarta.ws.rs.*;

@Path("/users")
public class UserResource {
    @Path("/{userId}/notes")
    public NoteResource notes() { return new NoteResource(); }
}
`;
    const items = `package com.shop.sub;
import jakarta.ws.rs.*;
import jakarta.ws.rs.core.MediaType;

@Produces(MediaType.APPLICATION_JSON)
public class ItemResource {
    @GET
    public String list() { return ""; }

    @GET
    @Path("/{itemId: \\\\d+}")
    public String one(@PathParam("itemId") long id) { return ""; }

    @Path("/{itemId}/tags")
    public TagResource tags() { return new TagResource(); }
}
`;
    const tags = `package com.shop.sub;
import jakarta.ws.rs.*;
public class TagResource {
    @POST
    public void add() {}
}
`;
    const audit = `package com.shop;
import jakarta.ws.rs.*;
@Path("/direct-audit")
public class AuditResource {
    @GET
    @Path("/events")
    public String events() { return ""; }
}
`;
    const notes = `package com.shop;
import jakarta.ws.rs.*;
public class NoteResource {
    @GET
    public String list() { return ""; }
}
`;
    const cycle = `package com.shop;
import jakarta.ws.rs.*;
@Path("/tree")
public class NodeResource {
    @GET
    public String read() { return ""; }
    @Path("/child")
    public NodeResource child() { return this; }
}
`;
    const ktLocator = `package com.shop
import jakarta.ws.rs.GET
import jakarta.ws.rs.Path

@Path("/kt")
class KtRoot {
    @Path("/sub")
    fun sub() = KtSub()
}

class KtSub {
    @GET
    @Path("/ping")
    fun ping() = "pong"
}
`;
    const sources = [
      src("/p/src/main/java/com/shop/ShopApp.java", app),
      src("/p/src/main/java/com/shop/OrderResource.java", orders),
      src("/p/src/main/java/com/shop/UserResource.java", users),
      src("/p/src/main/java/com/shop/sub/ItemResource.java", items),
      src("/p/src/main/java/com/shop/sub/TagResource.java", tags),
      src("/p/src/main/java/com/shop/AuditResource.java", audit),
      src("/p/src/main/java/com/shop/NoteResource.java", notes),
      src("/p/src/main/java/com/shop/NodeResource.java", cycle),
      src("/p/src/main/kotlin/com/shop/KtRoot.kt", ktLocator),
    ];
    const routes = jaxrsRoutes(sources);
    expect(routes.map((r) => `${r.method} ${r.url} (${r.controller}.${r.methodName})`)).toEqual([
      "GET /api/orders/{orderId}/items (ItemResource.list)",
      "GET /api/orders/{orderId}/items/{itemId} (ItemResource.one)",
      "POST /api/orders/{orderId}/items/{itemId}/tags (TagResource.add)",
      // JAX-RS §3.7.2: AuditResource's class `@Path("/direct-audit")` is ignored when dispatched via locator.
      "GET /api/orders/{orderId}/audit/events (AuditResource.events)",
      "GET /api/orders/{orderId}/notes (NoteResource.list)",
      "GET /api/users/{userId}/notes (NoteResource.list)",
      // AuditResource is also a root resource at its own `@Path("/direct-audit")`.
      "GET /api/direct-audit/events (AuditResource.events)",
      // Cycle stops cleanly at depth 0 without duplicating forever.
      "GET /api/tree (NodeResource.read)",
      "GET /api/kt/sub/ping (KtSub.ping)",
    ]);

    // When `NoteResource.java` is opened in the editor, both mounted parent paths are exposed on `list`.
    const [noteCtrl] = jaxrsControllersInSources("/p/src/main/java/com/shop/NoteResource.java", sources);
    expect(noteCtrl!.endpoints[0]!.paths).toEqual(["/api/orders/{orderId}/notes", "/api/users/{userId}/notes"]);
  });

  it("inherits annotations from interfaces and abstract base classes, and excludes non-JAX-RS / clients", () => {
    const api = `package com.acme;
import jakarta.ws.rs.*;
import jakarta.ws.rs.core.MediaType;

@Path("/pets")
@Produces(MediaType.APPLICATION_JSON)
public interface PetsApi {
    @GET
    @Path("/{id}")
    String find(@PathParam("id") String id, @QueryParam("expand") String expand);
}
`;
    const impl = `package com.acme;
import jakarta.ws.rs.Path;

@Path("/pets")
public class PetsResource implements PetsApi {
    public String find(String id, String expand) { return ""; }
}
`;
    const healthApi = `package com.acme;
import jakarta.ws.rs.*;
public interface HealthApi {
    @GET
    @Path("/health")
    default String health() { return "ok"; }
}
`;
    const subApi = `package com.acme;
import jakarta.ws.rs.*;
@Path("/v2/pets")
public interface PetsV2Api extends PetsApi {}
`;
    const base = `package com.acme;
import jakarta.ws.rs.*;

public abstract class BaseResource {
    @GET
    @Path("/ping")
    public String ping() { return "ok"; }
}
`;
    const child = `package com.acme;
import jakarta.ws.rs.*;

@Path("/admin")
public class AdminResource extends BaseResource implements HealthApi {}
`;
    const restClient = `package com.acme;
import jakarta.ws.rs.*;
import org.eclipse.microprofile.rest.client.inject.RegisterRestClient;

@RegisterRestClient
@Path("/remote")
public interface RemoteClient {
    @GET
    String fetch();
}
`;
    const retrofit = `package com.acme;
import retrofit2.http.GET;
import retrofit2.http.Path;

@Path("/not-jaxrs")
public class RetrofitLike {
    @GET
    public String x() { return ""; }
}
`;
    const mixedImportShadowing = `package com.acme;
import jakarta.ws.rs.*;
import retrofit2.http.GET;
import static jakarta.ws.rs.HttpMethod.POST;

@Path("/mixed")
public class MixedResource {
    // Explicit retrofit2.http.GET must NOT be indexed as JAX-RS GET.
    @GET
    public String retrofitGet() { return ""; }

    // Static import of HttpMethod.POST must NOT shadow jakarta.ws.rs.* @POST annotation.
    @POST
    public String jaxrsPost() { return ""; }
}
`;
    const dynamicPath = `package com.acme;
import jakarta.ws.rs.*;

@Path("/dyn")
public class DynResource {
    @GET
    @Path(computePath())
    public String bad() { return ""; }
}
`;
    const routes = jaxrsRoutes([
      src("/p/src/main/java/com/acme/PetsApi.java", api),
      src("/p/src/main/java/com/acme/PetsResource.java", impl),
      src("/p/src/main/java/com/acme/HealthApi.java", healthApi),
      src("/p/src/main/java/com/acme/PetsV2Api.java", subApi),
      src("/p/src/main/java/com/acme/BaseResource.java", base),
      src("/p/src/main/java/com/acme/AdminResource.java", child),
      src("/p/src/main/java/com/acme/RemoteClient.java", restClient),
      src("/p/src/main/java/com/acme/RetrofitLike.java", retrofit),
      src("/p/src/main/java/com/acme/MixedResource.java", mixedImportShadowing),
      src("/p/src/main/java/com/acme/DynResource.java", dynamicPath),
    ]);
    expect(routes.map((r) => `${r.method} ${r.url} (${r.controller}.${r.methodName})`)).toEqual([
      "GET /pets/{id} (PetsResource.find)",
      "GET /admin/ping (AdminResource.ping)",
      "GET /admin/health (AdminResource.health)",
      "POST /mixed (MixedResource.jaxrsPost)",
      "GET /v2/pets/{id} (PetsV2Api.find)",
    ]);

    // A `src/test/` stub implementing a production JAX-RS interface must not suppress the production interface.
    const testStub = `package com.acme;
import jakarta.ws.rs.*;
@Path("/pets")
public class TestOrdersStub implements OrdersApi {
    public String get(String id) { return ""; }
}
`;
    const prodApi = `package com.acme;
import jakarta.ws.rs.*;
@Path("/orders")
public interface OrdersApi {
    @GET
    @Path("/{id}")
    String get(@PathParam("id") String id);
}
`;
    const prodVsTest = jaxrsRoutes(
      [
        src("/p/src/main/java/com/acme/OrdersApi.java", prodApi),
        src("/p/src/test/java/com/acme/TestOrdersStub.java", testStub),
      ],
      { quarkusPaths: new Map([["/p", "/api"]]) },
    );
    expect(prodVsTest.map((r) => `${r.method} ${r.url} (${r.controller})`)).toEqual([
      "GET /pets/{id} (TestOrdersStub)",
      "GET /api/orders/{id} (OrdersApi)",
    ]);
  });

  it("parses dotted and nested Java return types on endpoints and sub-resource locators", () => {
    const root = `package com.acme;
import jakarta.ws.rs.*;
import com.other.ImportedOuter;

@Path("/v1")
public class QualifiedResource {
    @GET
    @Path("/resp")
    public jakarta.ws.rs.core.Response resp() { return null; }

    @GET
    @Path("/list")
    public java.util.List<String> list() { return null; }

    @Path("/fqn")
    public com.acme.sub.SubResource fqn() { return null; }

    @Path("/wrong-fqn")
    public com.wrong.SubResource wrongFqn() { return null; }

    @Path("/cls")
    public java.lang.Class<com.acme.sub.SubResource> cls() { return null; }

    @Path("/wild")
    public Class<? extends com.acme.sub.SubResource> wild() { return null; }

    @Path("/nested")
    public Outer.Inner nested() { return null; }

    @Path("/imported-nested")
    public ImportedOuter.Child importedNested() { return null; }
}
`;
    const sub = `package com.acme.sub;
import jakarta.ws.rs.*;
public class SubResource {
    @GET
    public String ok() { return ""; }
}
`;
    const outer = `package com.acme;
import jakarta.ws.rs.*;
public class Outer {
    public static class Inner {
        @POST
        public void save() {}
    }
}
`;
    const importedOuter = `package com.other;
import jakarta.ws.rs.*;
public class ImportedOuter {
    public static class Child {
        @DELETE
        public void drop() {}
    }
}
`;
    const routes = jaxrsRoutes([
      src("/p/src/main/java/com/acme/QualifiedResource.java", root),
      src("/p/src/main/java/com/acme/sub/SubResource.java", sub),
      src("/p/src/main/java/com/acme/Outer.java", outer),
      src("/p/src/main/java/com/other/ImportedOuter.java", importedOuter),
    ]);
    expect(routes.map((r) => `${r.method} ${r.url} (${r.controller}.${r.methodName})`)).toEqual([
      "GET /v1/resp (QualifiedResource.resp)",
      "GET /v1/list (QualifiedResource.list)",
      "GET /v1/fqn (SubResource.ok)",
      "GET /v1/cls (SubResource.ok)",
      "GET /v1/wild (SubResource.ok)",
      "POST /v1/nested (Inner.save)",
      "DELETE /v1/imported-nested (Child.drop)",
    ]);
  });
});
