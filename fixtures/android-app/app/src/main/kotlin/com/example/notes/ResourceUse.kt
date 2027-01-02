package com.example.notes

import com.example.notes.databinding.ActivityMainBinding

/** The ids of the resources a note screen uses. */
val noteScreen = listOf(
    R.layout.activity_main,
    R.id.greeting,
    R.string.greeting,
    R.string.app_name,
    R.color.accent,
    R.drawable.badge,
)

/** The same view through ViewBinding. */
fun noteTitle(binding: ActivityMainBinding): CharSequence = binding.greeting.text
