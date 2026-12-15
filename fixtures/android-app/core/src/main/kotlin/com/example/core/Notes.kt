package com.example.core

object Notes {
    fun title(greeting: String, tier: String, debug: Boolean): String =
        if (debug) "$greeting ($tier, debug)" else "$greeting ($tier)"
}
