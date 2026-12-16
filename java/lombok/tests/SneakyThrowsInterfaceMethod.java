import java.io.IOException;
import java.util.function.Supplier;
import lombok.SneakyThrows;

/** @SneakyThrows on body-less interface methods, constructors and methods with lambdas (#7190). */
public class SneakyThrowsInterfaceMethod {
    interface Service {
        // javac warns that the annotation is ignored; ECJ used to report an error.
        @SneakyThrows
        String upload(String name);

        @SneakyThrows
        default String fallback() {
            throw new IOException("fallback");
        }
    }

    static final class Impl implements Service {
        @SneakyThrows
        @Override
        public String upload(String name) {
            if (name.isEmpty()) throw new IOException("empty");
            return name;
        }
    }

    static final class Created {
        final String value;

        @SneakyThrows
        Created(String value) {
            super();
            if (value == null) throw new IOException("null");
            this.value = value;
        }
    }

    @SneakyThrows
    static String withLambdas(String value) {
        Supplier<String> supplier = () -> value.toUpperCase();
        Runnable check = () -> {
            if (supplier.get().isEmpty()) throw new IllegalStateException();
        };
        check.run();
        if (value.equals("x")) throw new IOException("x");
        return supplier.get();
    }

    static Throwable thrown(Runnable action) {
        try {
            action.run();
            return null;
        } catch (Throwable t) {
            return t;
        }
    }

    public static void main(String[] args) {
        Service service = new Impl();
        assert service.upload("a").equals("a");
        assert thrown(() -> service.upload("")) instanceof IOException;
        assert thrown(service::fallback) instanceof IOException;
        assert new Created("v").value.equals("v");
        assert thrown(() -> new Created(null)) instanceof IOException;
        assert withLambdas("ab").equals("AB");
        assert thrown(() -> withLambdas("x")) instanceof IOException;
    }
}
