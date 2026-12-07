/// Sums prices in cents.
public func total(_ prices: [Int]) -> Int {
    prices.reduce(0, +)
}
