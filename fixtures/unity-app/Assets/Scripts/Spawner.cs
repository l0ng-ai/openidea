using UnityEngine;

// Everything here is used by Unity only: it calls the messages by name and fills the serialized
// fields in the Inspector. `Forgotten` and `cache` are the two members nothing uses.
public class Spawner : MonoBehaviour
{
    [SerializeField] private GameObject prefab;
    [SerializeField] private int count = 3;
    private int cache;

    private void Awake() => Debug.Log(prefab);
    private void OnEnable() => Debug.Log(count);
    private void Start() => Debug.Log("start");
    private void Update() => Debug.Log("update");
    private void FixedUpdate() => Debug.Log("physics");
    private void LateUpdate() => Debug.Log("late");
    private void OnCollisionEnter(Collision collision) => Debug.Log(collision);
    private void OnTriggerEnter(Collider other) => Debug.Log(other);
    private void OnValidate() => Debug.Log("validate");
    private void Reset() => Debug.Log("reset");
    private void OnDisable() => Debug.Log("off");
    private void OnDestroy() => Debug.Log("gone");
    private void OnGUI() { } // Intentional: the analyzer reports empty messages (UNT0001).

    private void Forgotten() => Debug.Log("never called");
}
