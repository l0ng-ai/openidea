#ifndef OPENIDEA_PULSE_INCLUDED
#define OPENIDEA_PULSE_INCLUDED

cbuffer PulseSettings
{
    float4 _Time;
    float _Pulse;
};

// Oscillates between 0.5 and 1.0.
float Pulse(float seconds)
{
    return lerp(0.5, 1.0, saturate(0.5 * sin(seconds * _Pulse) + 0.5));
}

#endif
