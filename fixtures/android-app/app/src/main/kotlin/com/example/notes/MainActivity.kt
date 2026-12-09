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
        val title = Notes.title(getString(R.string.greeting), Tier.NAME, BuildConfig.DEBUG)
        val lengths = drafts().map { draft -> draft.length }
        binding.greeting.text = NoteFormatter.format(title, lengths.sum())
        val unused = BuildConfig.APPLICATION_ID
    }

    /** A suspending generator (a stdlib coroutine): its lines and locals are debugger targets. */
    private fun drafts(): List<String> =
        sequence {
            for (i in 1..3) {
                val draft = "draft $i"
                yield(draft)
            }
        }.toList()
}
