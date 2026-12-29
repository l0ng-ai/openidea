module app;

import std::io;
import app::math;

fn void main() {
    int sum = math::sum_up_to(9);
    // Set a breakpoint here
    int doubled = sum * 2;
    io::printfn("C3 fixture sum: %d (doubled: %d)", sum, doubled);
}
