module app::math;

<*
 Sums the integers from 1 to n inclusive.
 @param n : "The upper bound"
*>
fn int sum_up_to(int n) {
    int total = 0;
    for (int i = 1; i <= n; i++) {
        total += i;
    }
    return total;
}
