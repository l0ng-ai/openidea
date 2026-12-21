using Calc;
using Xunit;

public class MtpTests
{
    [Fact]
    public void Adds() => Assert.Equal(3, Calculator.Add(1, 2));
}
