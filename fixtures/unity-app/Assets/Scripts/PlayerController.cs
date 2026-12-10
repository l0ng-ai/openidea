using Game.Core;
using UnityEngine;

[RequireComponent(typeof(Health))]
public class PlayerController : MonoBehaviour
{
    [SerializeField] private float speed = 5f;

    private Health health;

    private void Start()
    {
        health = GetComponent<Health>();
        health.Died += OnDied;
    }

    private void Update()
    {
        var unused = 0; // Intentional warning: assigned but never used.
        var direction = new Vector3(Input.GetAxis("Horizontal"), 0f, Input.GetAxis("Vertical"));
        transform.Translate(direction * (speed * Time.deltaTime));
    }

    private void OnDied() => Debug.Log("Game over");

    // TODO: respawn at the last checkpoint instead of ending the game.
}
