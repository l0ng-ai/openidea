using System;
using UnityEngine;

namespace Game.Core
{
    /// <summary>Hit points of anything that can be damaged.</summary>
    public class Health : MonoBehaviour
    {
        [SerializeField] private int maxHealth = 100;

        public int Current { get; private set; }

        public event Action Died;

        private void Awake() => Current = maxHealth;

        public void Damage(int amount)
        {
            Current = Math.Max(0, Current - amount);
            if (Current == 0)
            {
                Debug.Log($"{name} died");
                Died?.Invoke();
            }
        }
    }
}
