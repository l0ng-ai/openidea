package sample;

import org.testng.Assert;
import org.testng.annotations.BeforeClass;
import org.testng.annotations.DataProvider;
import org.testng.annotations.Test;

public class TestngSampleTest {
    @Test
    public void passes() {
        System.out.println("hello testng");
    }

    @Test
    public void fails() {
        Assert.fail("boom");
    }

    @DataProvider
    public Object[][] values() {
        return new Object[][] {{"a"}, {"b"}};
    }

    @Test(dataProvider = "values")
    public void provided(String value) {
        Assert.assertEquals(value, "a");
    }

    public static class BrokenSetUp {
        @BeforeClass
        public void setUp() {
            throw new IllegalStateException("no database");
        }

        @Test
        public void never() {}
    }
}
