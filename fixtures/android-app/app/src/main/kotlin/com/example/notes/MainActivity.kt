package com.example.notes

import android.app.Activity
import android.os.Bundle
import com.example.core.Notes
import com.example.notes.databinding.ActivityMainBinding

class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        // TODO: list the saved notes
        binding.greeting.text = Notes.title(getString(R.string.greeting), Tier.NAME, BuildConfig.DEBUG)
        val unused = BuildConfig.APPLICATION_ID
    }
}
