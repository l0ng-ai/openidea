package com.example.app;

import com.example.biz.BomMaterials;

public class App {
    public static void main(String[] args) {
        System.out.println(new BomMaterials().describe("steel"));
    }
}
