package com.example.library

import java.time.LocalDate

final case class Book(isbn: String, title: String, author: String, year: Int)

final case class Loan(book: Book, member: String, due: LocalDate)

sealed trait LoanResult

final case class LoanOk(loan: Loan) extends LoanResult

final case class LoanUnavailable(reason: String) extends LoanResult

class Library(val loanDays: Long = 14) {
  private val books = scala.collection.mutable.LinkedHashMap.empty[String, Book]
  private val loans = scala.collection.mutable.LinkedHashMap.empty[String, Loan]

  def add(book: Book): Unit = {
    require(book.isbn.nonEmpty, "ISBN required")
    books(book.isbn) = book
  }

  def search(query: String): List[Book] = {
    val q = query.toLowerCase
    val matches = (book: Book) =>
      book.title.toLowerCase.contains(q) || book.author.toLowerCase.contains(q)
    books.valuesIterator.filter(matches).toList
  }

  def lend(isbn: String, member: String, today: LocalDate = LocalDate.now()): LoanResult =
    books.get(isbn) match {
      case None => LoanUnavailable(s"unknown ISBN $isbn")
      case Some(book) if loans.contains(isbn) =>
        LoanUnavailable(s"'${book.title}' is already on loan")
      case Some(book) =>
        val loan = Loan(book, member, today.plusDays(loanDays))
        loans(isbn) = loan
        LoanOk(loan)
    }

  def giveBack(isbn: String): Boolean = loans.remove(isbn).isDefined

  def overdue(today: LocalDate): List[Loan] =
    loans.valuesIterator.filter(_.due.isBefore(today)).toList

  def size: Int = books.size
}