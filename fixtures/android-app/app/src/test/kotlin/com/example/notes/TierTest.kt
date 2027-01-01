package com.example.notes

import org.junit.Assert.assertTrue
import org.junit.Test

class TierTest {
    @Test
    fun nameIsKnown() {
        assertTrue(Tier.NAME == "free" || Tier.NAME == "paid")
    }

    @Test
    fun optInFailure() {
        // FIXME: fails on purpose with -PopenideaFail
        assertTrue(System.getProperty("openideaFail") == null)
    }
}
