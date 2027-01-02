package com.example.library

import java.time.LocalDate

object App {
  def main(args: Array[String]): Unit = {
    val library = new Library()
    library.add(Book("978-0134685991", "Effective Java", "Joshua Bloch", 2018))
    library.add(Book("978-1617293290", "Scala in Action", "Raychaudhuri", 2013))
    library.add(Book("978-0201633610", "Design Patterns", "Gamma", 1994))

    // Set a breakpoint here (QA: debugger) and inspect `library`.
    library.lend("978-0134685991", "alice", LocalDate.of(2024, 1, 1)) match {
      case LoanOk(loan) => println(s"Lent '${loan.book.title}' until ${loan.due}")
      case LoanUnavailable(reason) => println(s"Cannot lend: $reason")
    }
    library.search("java").foreach(book => println(s"Found: ${book.title} (${book.year})"))
  }
}