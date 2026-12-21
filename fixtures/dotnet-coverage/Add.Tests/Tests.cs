using Calc;
using Xunit;

public class AddTests
{
    [Fact]
    public void Adds() => Assert.Equal(3, Calculator.Add(1, 2));
}
