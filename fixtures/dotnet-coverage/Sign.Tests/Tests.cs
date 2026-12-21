using Calc;
using Xunit;

public class SignTests
{
    [Fact]
    public void Positive() => Assert.Equal("positive", Calculator.Sign(1));
}
