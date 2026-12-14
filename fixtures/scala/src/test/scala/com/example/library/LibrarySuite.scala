package com.example.library

import java.time.LocalDate

class LibrarySuite extends munit.FunSuite {
  private val day = LocalDate.of(2024, 3, 1)

  private def library(): Library = {
    val lib = new Library(loanDays = 7)
    lib.add(Book("1", "Scala in Action", "Raychaudhuri", 2013))
    lib.add(Book("2", "Effective Java", "Bloch", 2018))
    lib
  }

  test("search matches title and author") {
    assertEquals(library().search("raychaudhuri").map(_.isbn), List("1"))
    assertEquals(library().search("java").size, 1)
  }

  test("a book cannot be lent twice") {
    val lib = library()
    assert(lib.lend("1", "alice", day).isInstanceOf[LoanOk])
    assert(lib.lend("1", "bob", day).isInstanceOf[LoanUnavailable])
    assert(lib.giveBack("1"))
  }

  test("overdue loans") {
    val lib = library()
    lib.lend("2", "carol", day)
    assertEquals(lib.overdue(day.plusDays(8)).size, 1)
  }
}