// Stand-in for the part of UnityEngine.CoreModule.dll the fixture uses.
using System;

namespace UnityEngine
{
    public class Object
    {
        public string name { get; set; }
    }

    public class Component : Object
    {
        public GameObject gameObject { get; }
        public Transform transform { get; }
        public T GetComponent<T>() where T : Component => default;
    }

    public class Behaviour : Component
    {
        public bool enabled { get; set; }
    }

    public class MonoBehaviour : Behaviour { }

    public class GameObject : Object { }

    public class Transform : Component
    {
        public Vector3 position { get; set; }
        public void Translate(Vector3 translation) { }
    }

    public class Collider : Component { }

    public class Collision { }

    public struct Vector3
    {
        public float x, y, z;
        public Vector3(float x, float y, float z) { this.x = x; this.y = y; this.z = z; }
        public static Vector3 zero => default;
        public static Vector3 operator *(Vector3 a, float d) => new Vector3(a.x * d, a.y * d, a.z * d);
    }

    public static class Debug
    {
        public static void Log(object message) { }
    }

    public static class Input
    {
        public static float GetAxis(string axisName) => 0f;
    }

    public static class Time
    {
        public static float deltaTime => 0f;
    }

    [AttributeUsage(AttributeTargets.Field)]
    public sealed class SerializeField : Attribute { }

    [AttributeUsage(AttributeTargets.Class, AllowMultiple = true)]
    public sealed class RequireComponent : Attribute
    {
        public RequireComponent(Type requiredComponent) { }
    }

    public class GUILayout
    {
        public static bool Button(string text) => false;
    }
}
