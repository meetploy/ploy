<script setup lang="ts">
import { ref } from "vue";

const count = ref(0);
</script>

<template>
	<div class="container">
		<h1>Vue App</h1>
		<p>Welcome to the Vue.js example application.</p>
		<div class="counter">
			<button @click="count++">Count is: {{ count }}</button>
		</div>
	</div>
</template>

<style>
.container {
	max-width: 800px;
	margin: 0 auto;
	padding: 2rem;
	text-align: center;
	font-family:
		system-ui,
		-apple-system,
		sans-serif;
}

h1 {
	color: #42b883;
}

.counter {
	margin-top: 2rem;
}

button {
	background-color: #42b883;
	color: white;
	border: none;
	padding: 0.75rem 1.5rem;
	font-size: 1rem;
	border-radius: 8px;
	cursor: pointer;
	transition: background-color 0.2s;
}

button:hover {
	background-color: #33a06f;
}
</style>
