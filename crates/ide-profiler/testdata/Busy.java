package com.example;

public class Busy {
    static long sink;

    public static void main(String[] args) {
        long end = System.nanoTime() + 1_500_000_000L;
        while (System.nanoTime() < end) {
            sink += spin(20_000);
            sink += allocate(200).length;
        }
        System.out.println(sink);
    }

    static long spin(int n) {
        long x = 0;
        for (int i = 0; i < n; i++) {
            x += (long) i * i % 7;
        }
        return x;
    }

    static int[] allocate(int n) {
        return new int[n];
    }
}
