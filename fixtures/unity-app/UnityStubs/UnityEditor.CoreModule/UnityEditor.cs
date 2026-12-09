// Stand-in for the part of UnityEditor.CoreModule.dll the fixture uses.
using System;

namespace UnityEditor
{
    public class Editor : UnityEngine.Object
    {
        public UnityEngine.Object target { get; }
        public virtual void OnInspectorGUI() { }
        public bool DrawDefaultInspector() => false;
    }

    [AttributeUsage(AttributeTargets.Class)]
    public sealed class CustomEditor : Attribute
    {
        public CustomEditor(Type inspectedType) { }
    }
}
