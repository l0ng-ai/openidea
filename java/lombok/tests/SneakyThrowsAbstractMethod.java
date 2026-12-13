import lombok.SneakyThrows;

/** An explicit abstract method still has no body to wrap: both compilers must reject it. */
public abstract class SneakyThrowsAbstractMethod {
    @SneakyThrows
    abstract void run();
}
