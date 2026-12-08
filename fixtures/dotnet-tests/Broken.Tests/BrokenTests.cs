using Xunit;

namespace Shop.Broken.Tests;

// Does not build on purpose: the Unit Tests window reports the build error and lists the other projects.
public class BrokenTests
{
    [Fact]
    public void Compiles() => Assert.True(MissingType.Value);
}
