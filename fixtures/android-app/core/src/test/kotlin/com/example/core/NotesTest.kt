package com.example.core

import org.junit.Assert.assertEquals
import org.junit.Test

class NotesTest {
    @Test
    fun title() {
        assertEquals("Hi (free)", Notes.title("Hi", "free", false))
    }
}
