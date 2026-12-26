package com.example.ehr;

import com.example.common.Greeting;
import com.example.her.HerMark;

public final class EhrService {
    private EhrService() {}

    public static String greet(String name) {
        return Greeting.message(name) + " / " + HerMark.mark();
    }
}
